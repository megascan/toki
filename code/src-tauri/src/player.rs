//! Player module — hybrid B:
//! - ani-cli resolves streams (scrapers stay outside Toki)
//! - default playback is in-app (loopback HLS proxy + hls.js, see stream_proxy)
//! - external mpv under Toki control via JSON IPC is the fallback
//!
//! Every command is `#[tauri::command(async)]`: sync commands run on the main
//! thread, and a resolve can chain many ani-cli runs (tens of seconds).
//! See docs/player-ani-cli.md.

use crate::process::{run_command_bounded, run_command_until, RunError};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const ANI_CLI_RESOLVE_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_EPISODE_PROBE_BUDGET: Duration = Duration::from_secs(30);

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

fn run_version_with_timeout(bin: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    if args.is_empty() {
        return None;
    }
    let mut cmd = Command::new(bin);
    cmd.args(args);
    let output = run_command_bounded(&mut cmd, timeout, None).ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    if let Some(line) = first_line(&stdout) {
        return Some(line);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    first_line(&stderr)
}

fn run_version(bin: &Path, args: &[&str]) -> Option<String> {
    run_version_with_timeout(bin, args, VERSION_PROBE_TIMEOUT)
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

/// Resolve ani-cli from the Settings override, else PATH.
fn resolve_ani_cli(override_path: Option<&str>) -> Result<PathBuf, String> {
    match override_path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => {
            let path = PathBuf::from(p);
            if is_executable(&path) {
                Ok(path)
            } else {
                Err(format!("ani-cli path is not an executable file: {p}"))
            }
        }
        None => find_on_path("ani-cli").ok_or_else(|| "ani-cli not found on PATH".to_string()),
    }
}

/// Probe system binaries used by the ani-cli player path.
pub fn probe(ani_cli_path: Option<&str>) -> PlayerProbe {
    let ani_cli = match ani_cli_path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(_) => match resolve_ani_cli(ani_cli_path) {
            Ok(path) => BinStatus {
                found: true,
                version: run_version(&path, &["-V"]),
                path: Some(path.display().to_string()),
            },
            Err(_) => BinStatus {
                found: false,
                path: None,
                version: None,
            },
        },
        None => probe_bin("ani-cli", &["-V"]),
    };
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

#[tauri::command(async)]
pub fn player_probe(ani_cli_path: Option<String>) -> PlayerProbe {
    probe(ani_cli_path.as_deref())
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
    /// Ask ani-cli for OP/ED skip flags (needs ani-skip; mpv playback only).
    pub skip: Option<bool>,
    /// Search the dubbed listing (`--dub`). Defaults to sub.
    pub dub: Option<bool>,
    /// Optional cancellation group/batch ID (`batch` or `batch:wave`).
    pub resolve_id: Option<String>,
    /// Whether to binary-search the provider's highest episode on `invalid episode`.
    /// Disabled during multi-candidate waves; defaults to true for single-listing calls.
    pub probe_max_episode: Option<bool>,
}

struct CancelEntry {
    flag: Arc<AtomicBool>,
    active: usize,
    seq: u64,
}

static RESOLVE_CANCELS: OnceLock<Mutex<HashMap<String, CancelEntry>>> = OnceLock::new();
static RESOLVE_SEQ: AtomicU64 = AtomicU64::new(1);
const MAX_CACHED_CANCEL_IDS: usize = 128;

fn resolve_cancels() -> &'static Mutex<HashMap<String, CancelEntry>> {
    RESOLVE_CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn prune_inactive_cancels(map: &mut HashMap<String, CancelEntry>) {
    if map.len() <= MAX_CACHED_CANCEL_IDS {
        return;
    }
    let mut inactive: Vec<(String, u64)> = map
        .iter()
        .filter(|(_, e)| e.active == 0)
        .map(|(k, e)| (k.clone(), e.seq))
        .collect();
    inactive.sort_by_key(|(_, seq)| *seq);
    let to_remove = map.len().saturating_sub(MAX_CACHED_CANCEL_IDS);
    for (k, _) in inactive.into_iter().take(to_remove) {
        map.remove(&k);
    }
}

struct ResolveGuard {
    id: String,
    flag: Arc<AtomicBool>,
}

impl ResolveGuard {
    fn flag(&self) -> &AtomicBool {
        &self.flag
    }
}

impl Drop for ResolveGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = resolve_cancels().lock() {
            if let Some(entry) = map.get_mut(&self.id) {
                entry.active = entry.active.saturating_sub(1);
            }
            prune_inactive_cancels(&mut map);
        }
    }
}

fn acquire_resolve_cancel(resolve_id: Option<&str>) -> Option<ResolveGuard> {
    let id = resolve_id.map(str::trim).filter(|s| !s.is_empty())?;
    let mut map = resolve_cancels().lock().ok()?;
    let parent_cancelled = id
        .split_once(':')
        .and_then(|(parent, _)| map.get(parent))
        .is_some_and(|e| e.flag.load(Ordering::Acquire));

    let seq = RESOLVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let entry = map.entry(id.to_string()).or_insert_with(|| CancelEntry {
        flag: Arc::new(AtomicBool::new(parent_cancelled)),
        active: 0,
        seq,
    });
    if parent_cancelled {
        entry.flag.store(true, Ordering::Release);
    }
    entry.active += 1;
    entry.seq = seq;
    let flag = Arc::clone(&entry.flag);
    Some(ResolveGuard {
        id: id.to_string(),
        flag,
    })
}

/// Cancel an in-flight resolve batch or wave (`resolve_id`), or all active
/// resolves when `resolve_id` is omitted/empty.
#[tauri::command]
pub fn player_cancel_resolve(resolve_id: Option<String>) {
    let Ok(mut map) = resolve_cancels().lock() else {
        return;
    };
    let seq = RESOLVE_SEQ.fetch_add(1, Ordering::Relaxed);
    match resolve_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            let entry = map.entry(id.to_string()).or_insert_with(|| CancelEntry {
                flag: Arc::new(AtomicBool::new(true)),
                active: 0,
                seq,
            });
            entry.flag.store(true, Ordering::Release);
            entry.seq = seq;

            let prefix = format!("{id}:");
            for (k, v) in map.iter() {
                if k.starts_with(&prefix) {
                    v.flag.store(true, Ordering::Release);
                }
            }
            prune_inactive_cancels(&mut map);
        }
        None => {
            for entry in map.values() {
                entry.flag.store(true, Ordering::Release);
            }
        }
    }
}

fn timeout_error_message(timeout: Duration) -> String {
    format!(
        "ani-cli timed out after {}s while resolving the stream.",
        timeout.as_secs().max(1)
    )
}

fn cancelled_error_message() -> String {
    "Stream resolution was cancelled.".into()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveResult {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_url: Option<String>,
    /// CDN often requires the embed-site origin (ani-cli --referrer).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referrer: Option<String>,
    /// force-media-title from ani-cli (proves which listing matched).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_title: Option<String>,
    pub quality_label: Option<String>,
    /// ani-skip flags ani-cli handed to mpv (chapters / skip script opts).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mpv_extra_args: Vec<String>,
    /// True when skip was requested and ani-skip was available to honor it.
    pub skip_applied: bool,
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
    // ani-cli dies with "No sources found" after any fetch error, so check the
    // curl exit first: 60 is a bad TLS cert, usually a DNS filter's block page.
    if let Some(host) = plain
        .lines()
        .find(|l| l.contains("connection error") && l.contains("curl exit 60"))
        .and_then(|l| l.split("://").nth(1))
        .and_then(|rest| rest.split('/').next())
    {
        return format!(
            "Couldn't verify {host}'s TLS certificate. A DNS filter or ad blocker (NextDNS, Pi-hole, AdGuard…) is likely blocking the stream host — allowlist it."
        );
    }
    if plain.contains("connection error") {
        return "Couldn't reach the stream host (network error). Check your connection or DNS filter.".into();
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
    if plain.contains("timed out") {
        return "ani-cli timed out while resolving the stream.".into();
    }
    if plain.contains("cancelled") {
        return cancelled_error_message();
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

struct DebugLinks {
    url: String,
    audio_url: Option<String>,
    subtitle_url: Option<String>,
    quality_label: Option<String>,
}

fn http_url(s: &str) -> Option<&str> {
    let s = s.trim();
    (s.starts_with("http://") || s.starts_with("https://")).then_some(s)
}

fn parse_debug_output(text: &str) -> Result<DebugLinks, String> {
    let text = strip_ansi(text);
    let mut listed: Vec<(String, String)> = Vec::new();
    let mut selected: Option<String> = None;
    let mut audio_url: Option<String> = None;
    let mut subtitle_url: Option<String> = None;
    let mut section = "";

    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if matches!(lower.as_str(), "all links:" | "selected link:" | "audio:" | "subtitles:") {
            section = match lower.as_str() {
                "selected link:" => "selected",
                "audio:" => "audio",
                "subtitles:" => "subs",
                _ => "all",
            };
            continue;
        }
        match section {
            "selected" if selected.is_none() => selected = http_url(t).map(str::to_string),
            "audio" if audio_url.is_none() => audio_url = http_url(t).map(str::to_string),
            "subs" if subtitle_url.is_none() => subtitle_url = http_url(t).map(str::to_string),
            _ => {
                if let Some((q, rest)) = t.split_once('>') {
                    if let Some(u) = http_url(rest.split('|').next().unwrap_or(rest)) {
                        listed.push((q.trim().to_string(), u.to_string()));
                    }
                }
            }
        }
    }

    let url = selected
        .or_else(|| listed.first().map(|(_, u)| u.clone()))
        .ok_or_else(|| String::from("ani-cli did not return a stream URL"))?;
    let quality_label = listed
        .iter()
        .find(|(_, u)| *u == url)
        .or(listed.first())
        .map(|(q, _)| q.clone());
    Ok(DebugLinks { url, audio_url, subtitle_url, quality_label })
}

/// Captured mpv argv from a fake player (name must contain "mpv" so ani-cli
/// uses the referrer branch).
#[derive(Debug, Clone, Default)]
struct CapturedPlayArgs {
    url: Option<String>,
    audio_url: Option<String>,
    referrer: Option<String>,
    subtitle_url: Option<String>,
    matched_title: Option<String>,
    skip_args: Vec<String>,
}

/// mpv flags ani-skip emits (via ani-cli `--skip`). Only these are forwarded
/// to Toki's mpv, so the frontend can't smuggle arbitrary options through.
fn is_skip_flag(arg: &str) -> bool {
    ["--chapters-file=", "--script-opts=", "--script="]
        .iter()
        .any(|p| arg.starts_with(p))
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
        if let Some(v) = line.strip_prefix("--audio-file=") {
            out.audio_url = Some(v.to_string());
            continue;
        }
        if let Some(v) = line
            .strip_prefix("--force-media-title=")
            .or_else(|| line.strip_prefix("--force-media-title "))
        {
            out.matched_title = Some(v.to_string());
            continue;
        }
        if is_skip_flag(line) {
            out.skip_args.push(line.to_string());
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

/// What to ask ani-cli for — shared by every resolve-time invocation.
#[derive(Clone, Copy)]
struct AniTarget<'a> {
    ani: &'a Path,
    query: &'a str,
    quality: &'a str,
    select_nth: Option<u32>,
    /// `--dub`: search the dubbed listing instead of sub.
    dub: bool,
}

impl AniTarget<'_> {
    /// Quality / match number / dub flags common to every run (query appended last by callers).
    fn apply(&self, cmd: &mut Command, episode: u32) {
        if let Some(path) = crate::dns::ani_cli_path_env() {
            cmd.env("PATH", path);
        }
        cmd.arg("-q").arg(self.quality).arg("-e").arg(episode.to_string());
        if let Some(n) = self.select_nth {
            if n > 0 {
                cmd.arg("-S").arg(n.to_string());
            }
        }
        if self.dub {
            cmd.arg("--dub");
        }
    }
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run_ani_cli_capture_with_timeout(
    t: AniTarget,
    episode: u32,
    skip: bool,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<(String, CapturedPlayArgs), RunError> {
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(RunError::Cancelled);
    }

    // The frontend races several title/match variants at once, often for the
    // same episode — each run needs its own capture dir.
    static RUN: AtomicU64 = AtomicU64::new(0);
    let tmp = std::env::temp_dir().join(format!(
        "toki-ani-capture-{}-{}-{}",
        std::process::id(),
        episode,
        RUN.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::create_dir_all(&tmp);
    let _tmp_guard = TempDirGuard(tmp.clone());

    let capture_file = tmp.join("args.txt");
    let player = match write_capture_player(&tmp) {
        Ok(p) => p,
        Err(e) => return Ok((e, CapturedPlayArgs::default())),
    };

    let mut cmd = Command::new(t.ani);
    cmd.env("ANI_CLI_PLAYER", &player)
        .env("ANI_CLI_NO_DETACH", "1")
        .env("ANI_CLI_EXIT_AFTER_PLAY", "1")
        .env("TOKI_MPV_CAPTURE", &capture_file)
        // Keep a real TTY-ish TERM so ani-cli does not force dmenu/rofi.
        .env("TERM", "xterm-256color")
        .arg("--no-detach")
        .arg("--exit-after-play");
    t.apply(&mut cmd, episode);
    if skip {
        cmd.arg("--skip");
    }
    cmd.arg(t.query);

    let combined = match run_command_bounded(&mut cmd, timeout, cancel) {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            format!("{stdout}\n{stderr}")
        }
        Err(RunError::Spawn(e)) => format!("spawn failed: {e}"),
        Err(RunError::Wait(e)) => format!("wait failed: {e}"),
        Err(e @ (RunError::TimedOut(_) | RunError::Cancelled)) => return Err(e),
    };

    let captured = std::fs::read_to_string(&capture_file)
        .map(|s| parse_captured_mpv_args(&s))
        .unwrap_or_default();

    Ok((combined, captured))
}

fn run_ani_cli_capture(
    t: AniTarget,
    episode: u32,
    skip: bool,
    cancel: Option<&AtomicBool>,
) -> Result<(String, CapturedPlayArgs), RunError> {
    run_ani_cli_capture_with_timeout(t, episode, skip, ANI_CLI_RESOLVE_TIMEOUT, cancel)
}

fn run_ani_cli_debug_until(
    t: AniTarget,
    episode: u32,
    deadline: Instant,
    timeout_label: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<String, RunError> {
    let mut cmd = Command::new(t.ani);
    cmd.env("ANI_CLI_PLAYER", "debug").env("TERM", "xterm-256color");
    t.apply(&mut cmd, episode);
    cmd.arg(t.query);

    match run_command_until(&mut cmd, deadline, timeout_label, cancel) {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            Ok(format!("{stdout}\n{stderr}"))
        }
        Err(RunError::Spawn(e)) => Ok(format!("spawn failed: {e}")),
        Err(RunError::Wait(e)) => Ok(format!("wait failed: {e}")),
        Err(e @ (RunError::TimedOut(_) | RunError::Cancelled)) => Err(e),
    }
}

fn run_ani_cli_debug(
    t: AniTarget,
    episode: u32,
    cancel: Option<&AtomicBool>,
) -> Result<String, RunError> {
    run_ani_cli_debug_until(
        t,
        episode,
        Instant::now() + ANI_CLI_RESOLVE_TIMEOUT,
        ANI_CLI_RESOLVE_TIMEOUT,
        cancel,
    )
}

fn episode_is_invalid(combined: &str) -> bool {
    strip_ansi(combined).to_lowercase().contains("invalid episode")
}

fn is_definitive_capture_failure(combined: &str) -> bool {
    let plain = strip_ansi(combined).to_lowercase();
    plain.contains("invalid episode") || plain.contains("connection error")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EpisodeProbe {
    Available,
    InvalidEpisode,
    Abort,
}

fn probe_provider_episode(
    t: AniTarget,
    episode: u32,
    deadline: Instant,
    total_budget: Duration,
    cancel: Option<&AtomicBool>,
) -> EpisodeProbe {
    match run_ani_cli_debug_until(t, episode, deadline, total_budget, cancel) {
        Ok(combined) => {
            if parse_debug_output(&combined).is_ok() {
                EpisodeProbe::Available
            } else if episode_is_invalid(&combined) {
                EpisodeProbe::InvalidEpisode
            } else {
                // Network error, Cloudflare block, spawn error, or other non-invalid-episode failure:
                // abort immediately rather than treating the error as a missing episode.
                EpisodeProbe::Abort
            }
        }
        Err(_) => EpisodeProbe::Abort,
    }
}

/// Binary-search highest episode the provider accepts for this title mapping.
/// Enforces a shared `total_budget` deadline and aborts immediately on
/// cancellation, timeout, or any non-invalid-episode error.
fn find_max_provider_episode(
    t: AniTarget,
    hi_hint: u32,
    cancel: Option<&AtomicBool>,
    total_budget: Duration,
) -> Option<u32> {
    let deadline = Instant::now() + total_budget;
    let mut hi = hi_hint.clamp(1, 200);
    if probe_provider_episode(t, 1, deadline, total_budget, cancel) != EpisodeProbe::Available {
        return None;
    }
    match probe_provider_episode(t, hi, deadline, total_budget, cancel) {
        EpisodeProbe::Available => return Some(hi),
        EpisodeProbe::Abort => return None,
        EpisodeProbe::InvalidEpisode => {}
    }
    let mut lo = 1u32;
    let mut best = 1u32;
    while lo <= hi {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) || Instant::now() >= deadline {
            return None;
        }
        let mid = lo + (hi - lo) / 2;
        match probe_provider_episode(t, mid, deadline, total_budget, cancel) {
            EpisodeProbe::Available => {
                best = mid;
                lo = mid + 1;
            }
            EpisodeProbe::InvalidEpisode => {
                if mid == 0 {
                    break;
                }
                hi = mid - 1;
            }
            EpisodeProbe::Abort => return None,
        }
    }
    Some(best)
}

fn validate_query(raw: &str) -> Result<&str, String> {
    let query = raw.trim();
    if query.is_empty() {
        return Err("Empty search query".into());
    }
    if query.starts_with('-') {
        return Err("Search query cannot start with '-'".into());
    }
    if query.bytes().any(|b| b.is_ascii_control()) {
        return Err("Search query cannot contain control characters".into());
    }
    Ok(query)
}

fn validate_quality(raw: Option<&str>) -> Result<String, String> {
    let Some(raw) = raw else {
        return Ok("best".to_string());
    };
    if raw.bytes().any(|b| b.is_ascii_control()) {
        return Err("Quality cannot contain control characters".into());
    }
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized == "best" || normalized == "worst" {
        return Ok(normalized);
    }
    let digits = normalized.strip_suffix('p').unwrap_or(&normalized);
    if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(normalized);
    }
    Err(format!("Invalid quality: {raw:?}"))
}

#[tauri::command(async)]
pub fn player_resolve(args: ResolveArgs) -> Result<ResolveResult, String> {
    let query = validate_query(&args.query)?;
    if args.episode == 0 {
        return Err("Episode must be >= 1".into());
    }
    let quality = validate_quality(args.quality.as_deref())?;

    let cancel_guard = acquire_resolve_cancel(args.resolve_id.as_deref());
    let cancel = cancel_guard.as_ref().map(ResolveGuard::flag);
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(cancelled_error_message());
    }

    let ani = resolve_ani_cli(args.ani_cli_path.as_deref())?;

    if find_on_path("fzf").is_none() {
        return Err("fzf not found — ani-cli requires it even for non-interactive resolve".into());
    }

    // ani-cli dies outright when --skip is set and ani-skip is missing, so
    // degrade to no-skip rather than failing the whole resolve.
    let skip = args.skip.unwrap_or(false) && find_on_path("ani-skip").is_some();
    let probe_max_episode = args.probe_max_episode.unwrap_or(true);
    let target = AniTarget {
        ani: &ani,
        query,
        quality: &quality,
        select_nth: args.select_nth,
        dub: args.dub.unwrap_or(false),
    };

    // Primary: capture real mpv argv (includes --referrer the CDN needs).
    let (combined, captured) = match run_ani_cli_capture(target, args.episode, skip, cancel) {
        Ok(res) => res,
        Err(RunError::Cancelled) => return Err(cancelled_error_message()),
        Err(RunError::TimedOut(d)) => return Err(timeout_error_message(d)),
        Err(e) => return Err(e.to_string()),
    };

    if let Some(url) = captured.url.clone() {
        // Prefer quality label from debug-style lines if present in log.
        let quality_label = parse_debug_output(&combined)
            .ok()
            .and_then(|d| d.quality_label);
        let (url, audio_url) = match captured.audio_url {
            Some(a) => (url, Some(a)),
            None => (crate::stream_proxy::master_with_audio(&url, captured.referrer.as_deref()).unwrap_or(url), None),
        };
        return Ok(ResolveResult {
            url,
            subtitle_url: captured.subtitle_url,
            audio_url,
            referrer: captured.referrer,
            matched_title: captured.matched_title,
            quality_label,
            mpv_extra_args: captured.skip_args,
            skip_applied: skip,
            ok: true,
        });
    }

    // Skip the redundant debug fallback when capture already reported a
    // definitive invalid episode or network failure.
    if is_definitive_capture_failure(&combined) {
        let mut msg = classify_ani_cli_failure(&combined, args.episode);
        if episode_is_invalid(&combined) && probe_max_episode {
            if let Some(max_ep) =
                find_max_provider_episode(target, args.episode, cancel, MAX_EPISODE_PROBE_BUDGET)
            {
                msg = format!(
                    "Episode {} isn't on this stream listing. Provider only has episodes 1–{} for this title (AniList may list more — cour split or upload lag). Try ep {} or lower. [providerMax={}]",
                    args.episode, max_ep, max_ep, max_ep
                );
            }
        }
        return Err(msg);
    }

    // Fallback: debug player (URL only — no referrer).
    let debug_out = match run_ani_cli_debug(target, args.episode, cancel) {
        Ok(out) => out,
        Err(RunError::Cancelled) => return Err(cancelled_error_message()),
        Err(RunError::TimedOut(d)) => return Err(timeout_error_message(d)),
        Err(e) => return Err(e.to_string()),
    };
    match parse_debug_output(&debug_out) {
        Ok(DebugLinks { url, audio_url, subtitle_url, quality_label }) => Ok(ResolveResult {
            url,
            subtitle_url,
            audio_url,
            referrer: None,
            matched_title: None,
            quality_label,
            mpv_extra_args: Vec::new(),
            skip_applied: false,
            ok: true,
        }),
        Err(_) => {
            let merged = format!("{combined}\n{debug_out}");
            let mut msg = classify_ani_cli_failure(&merged, args.episode);
            if episode_is_invalid(&merged) && probe_max_episode {
                if let Some(max_ep) =
                    find_max_provider_episode(target, args.episode, cancel, MAX_EPISODE_PROBE_BUDGET)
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

// ─── Search (ani-cli's provider search, one request) ────────────────────────
//
// ani-cli's `-S n` only ever sees its own search results, so Toki runs that
// same search once, scores every listing, and starts ani-cli just for the best
// few. Everything provider-specific lives here: the installed script decides
// the provider (`miruro_search` in 5.2+, `hianime_search` in 5.1); any other
// errors and the frontend falls back to trying `-S 1..3` blind.

const HIANIME_BASE: &str = "https://hianime.at";
const MIRURO_BASE: &str = "https://miruro.cx";
const PROVIDER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchArgs {
    pub query: String,
    pub ani_cli_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    /// ani-cli's `-S` number for this listing (1-based).
    pub index: u32,
    pub id: String,
    pub title: String,
    /// The listing's Japanese/romaji name (`data-jname`), often with a year: "Hunter x Hunter (2011)".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jname: Option<String>,
    /// "TV", "Movie", "OVA", "ONA", "Special", …
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Episodes the provider has (its episode badge).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episodes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anilist_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mal_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
}

/// Text between `start` and the next `end` after it.
fn between<'a>(s: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let at = s.find(start)? + start.len();
    let len = s[at..].find(end)?;
    Some(&s[at..at + len])
}

/// Type / episode count / Japanese name per listing slug, from the result cards.
/// Kept apart from `parse_search` so ani-cli's own `-S` order is untouched.
fn search_meta(main: &str) -> std::collections::HashMap<String, (Option<String>, Option<String>, Option<u32>)> {
    let mut out = std::collections::HashMap::new();
    for card in main.split("<div class=\"flw-item").skip(1) {
        let Some(detail) = card.split("<div class=\"film-detail\">").nth(1) else { continue };
        let Some(href) = between(detail, "<a href=\"", "\"") else { continue };
        let id = href.rsplit('/').next().unwrap_or("").to_string();
        let jname = between(detail, "data-jname=\"", "\"").map(unescape_html).filter(|j| !j.is_empty());
        let kind = between(detail, "<span class=\"fdi-item\">", "<").map(|k| k.trim().to_string());
        let episodes = between(card, "tick-eps\">", "<").and_then(|e| e.trim().parse().ok());
        out.insert(id, (jname, kind, episodes));
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum ProviderKind {
    Hianime,
    Miruro,
}

#[derive(Debug, PartialEq)]
struct Provider {
    kind: ProviderKind,
    base: String,
    agent: String,
}

/// `name="value"` at the start of a line in a shell script.
fn shell_assign<'a>(script: &'a str, name: &str) -> Option<&'a str> {
    let prefix = format!("{name}=\"");
    script.lines().find_map(|l| {
        let v = l.trim_start().strip_prefix(&prefix)?;
        v.find('"').map(|end| &v[..end])
    })
}

fn provider_from_script(script: &str) -> Result<Provider, String> {
    let (kind, var, default) = if script.contains("miruro_search()") {
        (ProviderKind::Miruro, "miruro_base", MIRURO_BASE)
    } else if script.contains("hianime_search()") {
        (ProviderKind::Hianime, "base_api", HIANIME_BASE)
    } else {
        return Err("This ani-cli searches a provider Toki can't query directly".into());
    };
    let base = shell_assign(script, var).filter(|b| b.starts_with("http")).unwrap_or(default);
    let agent = shell_assign(script, "agent").unwrap_or(PROVIDER_AGENT);
    Ok(Provider {
        kind,
        base: base.trim_end_matches('/').to_string(),
        agent: agent.to_string(),
    })
}

fn unescape_html(s: &str) -> String {
    s.replace("&#039;", "'").replace("&quot;", "\"").replace("&amp;", "&")
}

/// ani-cli's `hianime_search` sed pipeline: drop the "top 10" sidebar, split on
/// each `film-detail`, take the last `film-name` link's slug and title.
fn parse_search(page: &str) -> Vec<SearchHit> {
    let main = page.split("id=\"main-sidebar\"").next().unwrap_or("").replace('\n', " ");
    let mut out = Vec::new();
    for chunk in main.split("<div class=\"film-detail\">").skip(1) {
        // sed's leading `.*` is greedy: the last film-name in the chunk wins.
        let Some(at) = chunk.rfind("<h3 class=\"film-name\">") else { continue };
        let rest = chunk[at + "<h3 class=\"film-name\">".len()..].trim_start();
        let Some(rest) = rest.strip_prefix("<a href=\"") else { continue };
        let Some(end) = rest.find('"') else { continue };
        let href = &rest[..end];
        let Some(slash) = href.rfind('/') else { continue };
        let id = &href[slash + 1..];
        let rest = rest[end + 1..].trim_start();
        let Some(rest) = rest.strip_prefix("title=\"") else { continue };
        let Some(end) = rest.find('"') else { continue };
        if id.is_empty() {
            continue;
        }
        out.push(SearchHit {
            index: out.len() as u32 + 1,
            id: id.to_string(),
            title: unescape_html(&rest[..end]),
            jname: None,
            kind: None,
            episodes: None,
            anilist_id: None,
            mal_id: None,
            year: None,
        });
    }
    let meta = search_meta(&main);
    for hit in &mut out {
        if let Some((jname, kind, episodes)) = meta.get(&hit.id).cloned() {
            hit.jname = jname;
            hit.kind = kind;
            hit.episodes = episodes;
        }
    }
    out
}

fn js_string(s: &str) -> Option<(String, usize)> {
    let mut out = String::new();
    let mut chars = s.char_indices();
    while let Some((i, c)) = chars.next() {
        match c {
            '"' => return Some((out, i + 1)),
            '\\' => match chars.next()?.1 {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'r' => out.push('\r'),
                'u' => {
                    let hex: String = (0..4).filter_map(|_| chars.next().map(|(_, h)| h)).collect();
                    out.push(u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32).unwrap_or('\u{fffd}'));
                }
                other => out.push(other),
            },
            _ => out.push(c),
        }
    }
    None
}

fn js_string_after(s: &str, key: &str) -> Option<String> {
    let at = s.find(key)? + key.len();
    js_string(&s[at..]).map(|(v, _)| v)
}

fn js_number_after<T: std::str::FromStr>(s: &str, key: &str) -> Option<T> {
    let at = s.find(key)? + key.len();
    let rest = &s[at..];
    let end = rest.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(rest.len());
    rest[..end].parse().ok()
}

fn last_quoted_value<'a>(s: &'a str, key: &str, allow_empty: bool) -> Option<&'a str> {
    let mut end = s.len();
    while let Some(at) = s[..end].rfind(key) {
        let rest = &s[at + key.len()..];
        if let Some(q) = rest.find('"') {
            if allow_empty || q > 0 {
                return Some(&rest[..q]);
            }
        }
        end = at;
    }
    None
}

fn last_single_id<'a>(s: &'a str, key: &str) -> Option<&'a str> {
    let mut end = s.len();
    while let Some(at) = s[..end].rfind(key) {
        let rest = &s[at + key.len()..];
        if let Some(q) = rest.find('"') {
            if q > 0 && rest[q..].starts_with("\"]") {
                return Some(&rest[..q]);
            }
        }
        end = at;
    }
    None
}

fn miruro_item_parts(item: &str) -> Option<(&str, &str, &str, &str)> {
    let rest = item.strip_prefix("{id:\"")?;
    let q = rest.find('"')?;
    if q == 0 {
        return None;
    }
    let id = &rest[..q];
    let body = &rest[q + 1..];
    let mut end = body.len();
    while let Some(at) = body[..end].rfind("external_ids:{") {
        let ext_from = at + "external_ids:{".len();
        let tail = &body[ext_from..];
        let mut tend = tail.len();
        while let Some(t) = tail[..tend].rfind("},title:{") {
            let title_from = t + "},title:{".len();
            if let Some(f) = tail[title_from..].rfind("},format:") {
                return Some((id, &tail[..t], &tail[title_from..title_from + f], &tail[title_from + f..]));
            }
            tend = t;
        }
        end = at;
    }
    None
}

fn miruro_items(page: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in page.split('\n').filter(|l| l.contains("items:[")) {
        let Some(at) = line.rfind("items:[") else { continue };
        let body = &line[at + "items:[".len()..];
        let body = body.find("],entityItems:").map_or(body, |e| &body[..e]);
        let pieces: Vec<&str> = body.split("},{id:\"").collect();
        let last = pieces.len() - 1;
        for (i, p) in pieces.iter().enumerate() {
            let mut item = String::with_capacity(p.len() + 6);
            if i > 0 {
                item.push_str("{id:\"");
            }
            item.push_str(p);
            if i < last {
                item.push('}');
            }
            out.push(item);
        }
    }
    out
}

fn miruro_kind(format: &str) -> Option<String> {
    let kind = match format {
        "TV" | "TV_SHORT" => "TV",
        "MOVIE" => "Movie",
        "OVA" => "OVA",
        "ONA" => "ONA",
        "SPECIAL" => "Special",
        "MUSIC" => "Music",
        _ => return None,
    };
    Some(kind.to_string())
}

fn parse_miruro_search(page: &str) -> Vec<SearchHit> {
    let mut out = Vec::new();
    for item in miruro_items(page) {
        let Some((id, ext, title, tail)) = miruro_item_parts(&item) else { continue };
        let shown = last_quoted_value(title, "english:\"", false)
            .or_else(|| last_quoted_value(title, "romaji:\"", true))
            .unwrap_or(title);
        let mal = last_single_id(ext, "mal:[\"").unwrap_or("");
        let Some(anilist) = last_single_id(ext, "anilist:[\"") else { continue };
        let episodes = tail
            .find("episode_counts:{")
            .and_then(|at| {
                let counts = &tail[at..];
                let counts = &counts[..counts.find('}').unwrap_or(counts.len())];
                js_number_after::<u32>(counts, "sub:")
            })
            .or_else(|| js_number_after(tail, "episode_count:"));
        out.push(SearchHit {
            index: out.len() as u32 + 1,
            id: id.to_string(),
            title: shown.to_string(),
            jname: js_string_after(title, "romaji:\"").filter(|r| !r.is_empty()),
            kind: js_string_after(tail, "format:\"").as_deref().and_then(miruro_kind),
            episodes,
            anilist_id: anilist.parse().ok(),
            mal_id: mal.parse().ok(),
            year: js_number_after(tail, "season_year:"),
        });
    }
    out
}

fn installed_provider(ani_cli_path: Option<&str>) -> Result<Provider, String> {
    let ani = resolve_ani_cli(ani_cli_path)?;
    let script = std::fs::read_to_string(&ani).map_err(|e| format!("Couldn't read ani-cli: {e}"))?;
    provider_from_script(&script)
}

fn provider_fetch(provider: &Provider, path: &str, query: Option<(&str, &str)>) -> Result<String, String> {
    let url = format!("{}{}", provider.base, path);
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(10))
        .user_agent(&provider.agent)
        .build();
    let mut req = agent.get(&url);
    if let Some((k, v)) = query {
        req = req.query(k, v);
    }
    let page = match req.call() {
        Ok(resp) => resp.into_string().map_err(|e| format!("Search failed: {e}"))?,
        Err(ureq::Error::Status(code, _)) => return Err(format!("Search failed: HTTP {code}")),
        Err(e) => return Err(format!("Search failed: {e}")),
    };
    if page.to_ascii_lowercase().contains("<title>just a moment") {
        return Err("Search blocked by Cloudflare".into());
    }
    Ok(page)
}

#[tauri::command(async)]
pub fn player_search(args: SearchArgs) -> Result<Vec<SearchHit>, String> {
    let query = args.query.trim();
    if query.is_empty() {
        return Err("Empty search query".into());
    }
    let provider = installed_provider(args.ani_cli_path.as_deref())?;
    let plus = query.replace(' ', "+");
    match provider.kind {
        ProviderKind::Miruro => {
            Ok(parse_miruro_search(&provider_fetch(&provider, "/search", Some(("q", &plus)))?))
        }
        ProviderKind::Hianime => {
            Ok(parse_search(&provider_fetch(&provider, &format!("/search?keyword={plus}"), None)?))
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeasonsArgs {
    /// Listing slug from a search hit ("oshi-no-ko-season-2-682").
    pub id: String,
    pub ani_cli_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SeasonLink {
    pub id: String,
    pub title: String,
    /// The provider's own label: "Season 1", "Specials", "Movie", …
    pub label: String,
}

/// A listing page's "More Seasons" strip: every season the provider groups with it.
fn parse_seasons(page: &str) -> Vec<SeasonLink> {
    let Some(list) = page.split("<div class=\"os-list\">").nth(1) else { return Vec::new() };
    let list = list.split("<div class=\"clearfix\">").next().unwrap_or(list);
    let mut out = Vec::new();
    for item in list.split("<a href=\"").skip(1) {
        let Some(end) = item.find('"') else { continue };
        let id = item[..end].rsplit('/').next().unwrap_or("").to_string();
        let title = between(item, "title=\"", "\"").map(unescape_html).unwrap_or_default();
        let label = between(item, "<div class=\"title\">", "<").unwrap_or("").trim().to_string();
        if !id.is_empty() && !title.is_empty() {
            out.push(SeasonLink { id, title, label });
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiredDate {
    pub year: u32,
    pub month: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day: Option<u32>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ListingInfo {
    /// First air date ("Aired: Oct 5, 2026 to ?"), when the page gives one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aired: Option<AiredDate>,
    pub seasons: Vec<SeasonLink>,
    /// Episodes the listing really has (its episode list) — the search card's
    /// badge counts broadcast slots ("Saiki K." shows 24, holds 120 shorts).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episode_count: Option<u32>,
    /// Each episode's number (ani-cli's `-e`) and title, in list order.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub episodes: Vec<EpisodeName>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeName {
    pub number: String,
    pub title: String,
}

/// Decode the `\uXXXX` escapes the episode-list JSON leaves in titles ("Myst\u00e9rique").
fn decode_unicode_escapes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(at) = rest.find("\\u") {
        out.push_str(&rest[..at]);
        let hex = rest.get(at + 2..at + 6).and_then(|h| u32::from_str_radix(h, 16).ok()).and_then(char::from_u32);
        match hex {
            Some(c) => {
                out.push(c);
                rest = &rest[at + 6..];
            }
            None => {
                out.push_str("\\u");
                rest = &rest[at + 2..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// A listing's episodes from ani-cli's episode-list response.
fn parse_episode_list(list: &str, id: &str) -> Vec<EpisodeName> {
    let list = decode_unicode_escapes(list).replace('\\', "").replace("\\n", " ");
    list.split("ep-item")
        .skip(1)
        .filter(|item| item.contains(&format!("/watch/{id}?ep=")))
        .filter_map(|item| {
            let number = between(item, "data-number=\"", "\"")?.to_string();
            let title = item
                .find("ep-name")
                .and_then(|at| between(&item[at..], "title=\"", "\""))
                .map(unescape_html)
                .unwrap_or_default();
            Some(EpisodeName { number, title })
        })
        .collect()
}

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

fn parse_aired(page: &str) -> Option<AiredDate> {
    let at = page.find("Aired:")? + "Aired:".len();
    let mut text = String::new();
    let mut in_tag = false;
    for c in page[at..].chars().take(300) {
        match c {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                text.push(' ');
            }
            _ if !in_tag => text.push(c),
            _ => {}
        }
    }
    let words: Vec<&str> = text.split(|c: char| c.is_whitespace() || c == ',').filter(|w| !w.is_empty()).collect();
    let mon = words.first()?.get(..3)?;
    let month = MONTHS.iter().position(|m| mon.eq_ignore_ascii_case(m))? as u32 + 1;
    let (day, year) = match (words.get(1)?.parse::<u32>(), words.get(2).and_then(|w| w.parse::<u32>().ok())) {
        (Ok(d), Some(y)) if d <= 31 => (Some(d), y),
        (Ok(y), _) if y > 1900 => (None, y),
        _ => return None,
    };
    (1900..2100).contains(&year).then_some(AiredDate { year, month, day })
}

fn take_number(s: &str) -> Option<&str> {
    let int = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    if int == 0 {
        return None;
    }
    let rest = &s[int..];
    let frac = rest
        .strip_prefix('.')
        .map(|r| r.find(|c: char| !c.is_ascii_digit()).unwrap_or(r.len()))
        .filter(|&n| n > 0)
        .map_or(0, |n| n + 1);
    Some(&s[..int + frac])
}

fn miruro_number_matches(page: &str) -> Vec<(usize, &str)> {
    let bytes = page.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let key = match bytes[i] {
            b',' | b'{' | b';' => "number:",
            b'.' => "number=",
            _ => {
                i += 1;
                continue;
            }
        };
        let from = i + 1 + key.len();
        if page.get(i + 1..from) == Some(key) {
            if let Some(n) = take_number(&page[from..]) {
                out.push((from + n.len(), n));
                i = from + n.len();
                continue;
            }
        }
        i += 1;
    }
    out
}

fn miruro_episode_numbers(page: &str) -> Vec<String> {
    let mut nums: Vec<(f64, &str)> = miruro_number_matches(page)
        .into_iter()
        .filter_map(|(_, n)| n.parse::<f64>().ok().map(|v| (v, n)))
        .collect();
    nums.sort_by(|a, b| a.0.total_cmp(&b.0));
    nums.dedup_by(|b, a| a.0 == b.0);
    nums.into_iter().map(|(_, n)| n.to_string()).collect()
}

fn sveltekit_deferred<'a>(page: &'a str, key: &str) -> Option<&'a str> {
    let at = page.find(&format!("{key}:"))?;
    let near = &page[at..page.len().min(at + 120)];
    let d = near.find(".defer(")? + ".defer(".len();
    let n = take_number(&near[d..])?;
    let start = page.find(&format!(".resolve({n}, "))?;
    let block = &page[start..];
    Some(&block[..block.find("</script>").unwrap_or(block.len())])
}

fn miruro_episode_titles(block: &str) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    for (end, n) in miruro_number_matches(block) {
        let rest = &block[end..];
        let title = if let Some(r) = rest.strip_prefix(",title:\"") {
            js_string(r).map(|(t, _)| t)
        } else if rest.starts_with(';') {
            let head = &rest[..rest.len().min(12)];
            head.find(".title=\"").and_then(|t| js_string(&rest[t + ".title=\"".len()..]).map(|(v, _)| v))
        } else {
            None
        };
        if let Some(t) = title {
            out.entry(n.to_string()).or_insert(t);
        }
    }
    out
}

fn parse_miruro_episodes(page: &str) -> Vec<EpisodeName> {
    let titles = sveltekit_deferred(page, "episodesData").map(miruro_episode_titles).unwrap_or_default();
    miruro_episode_numbers(page)
        .into_iter()
        .map(|number| EpisodeName { title: titles.get(&number).cloned().unwrap_or_default(), number })
        .collect()
}

fn parse_miruro_aired(page: &str) -> Option<AiredDate> {
    let media = &page[page.find("data:{media:{")?..];
    let at = media.find("startDate:{")? + "startDate:{".len();
    let seg = &media[at..];
    let seg = &seg[..seg.find('}')?];
    let year: u32 = js_number_after(seg, "year:")?;
    let month: u32 = js_number_after(seg, "month:")?;
    ((1900..2100).contains(&year) && (1..=12).contains(&month)).then_some(AiredDate {
        year,
        month,
        day: js_number_after(seg, "day:"),
    })
}

fn parse_miruro_seasons(page: &str) -> Vec<SeasonLink> {
    let Some(block) = sveltekit_deferred(page, "seasonsData") else { return Vec::new() };
    let mut out = Vec::new();
    for item in block.split("{id:\"").skip(1) {
        let Some(q) = item.find('"') else { continue };
        let id = &item[..q];
        let title = last_quoted_value(item.split("},").next().unwrap_or(item), "english:\"", false)
            .or_else(|| last_quoted_value(item.split("},").next().unwrap_or(item), "romaji:\"", true))
            .unwrap_or("");
        let mut label = js_number_after::<u32>(item, "seasonNumber:").map(|n| format!("Season {n}")).unwrap_or_default();
        if let Some(p) = js_number_after::<u32>(item, "partNumber:") {
            label = format!("{label} Part {p}").trim().to_string();
        }
        if !id.is_empty() && !title.is_empty() {
            out.push(SeasonLink { id: id.to_string(), title: title.to_string(), label });
        }
    }
    out
}

fn miruro_listing(provider: &Provider, id: &str) -> Result<ListingInfo, String> {
    let page = provider_fetch(provider, &format!("/watch/{id}/x"), Some(("ep", "1")))?;
    let episodes = parse_miruro_episodes(&page);
    let episode_count = (!episodes.is_empty()).then_some(episodes.len() as u32);
    Ok(ListingInfo { aired: parse_miruro_aired(&page), seasons: parse_miruro_seasons(&page), episode_count, episodes })
}

#[tauri::command(async)]
pub fn player_listing(args: SeasonsArgs) -> Result<ListingInfo, String> {
    let id = args.id.trim();
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err("Bad listing id".into());
    }
    let provider = installed_provider(args.ani_cli_path.as_deref())?;
    if provider.kind == ProviderKind::Miruro {
        return miruro_listing(&provider, id);
    }
    if id.contains('_') {
        return Err("Bad listing id".into());
    }
    let page = provider_fetch(&provider, &format!("/{id}"), None)?;
    let num = id.rsplit('-').next().unwrap_or("");
    let episodes = provider_fetch(&provider, &format!("/api/theme/episode/list/{num}"), None)
        .map(|list| parse_episode_list(&list, id))
        .unwrap_or_default();
    let episode_count = (!episodes.is_empty()).then_some(episodes.len() as u32);
    Ok(ListingInfo { aired: parse_aired(&page), seasons: parse_seasons(&page), episode_count, episodes })
}

// ─── Playback session (mpv + IPC) ───────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayArgs {
    pub url: String,
    pub subtitle_url: Option<String>,
    #[serde(default)]
    pub audio_url: Option<String>,
    pub referrer: Option<String>,
    pub title: Option<String>,
    /// ani-skip flags from resolve; filtered through `is_skip_flag` again here.
    #[serde(default)]
    pub mpv_extra_args: Vec<String>,
    /// Seconds to start at (continuing from the in-app player).
    #[serde(default)]
    pub start: Option<f64>,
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

#[tauri::command(async)]
pub fn player_stop() -> Result<(), String> {
    crate::stream_proxy::stop_proxy();
    let mut slot = SESSION.lock().map_err(|_| "player lock poisoned")?;
    kill_session_locked(&mut slot);
    Ok(())
}

#[tauri::command(async)]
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
            if let Ok(u) = url::Url::parse(r) {
                if let Some(host) = u.host_str() {
                    let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
                    cmd.arg(format!("--http-header-fields=Origin: {}://{host}{port}", u.scheme()));
                }
            }
        }
    }
    if let Some(audio) = args.audio_url.as_deref().and_then(http_url) {
        cmd.arg(format!("--audio-file={audio}"));
    }
    for extra in args.mpv_extra_args.iter().filter(|a| is_skip_flag(a)) {
        cmd.arg(extra);
    }
    if let Some(start) = args.start.filter(|s| s.is_finite() && *s > 0.0) {
        cmd.arg(format!("--start={start:.1}"));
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
#[tauri::command(async)]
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
        args.audio_url.as_deref(),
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

fn validate_ipc_command(command: &[serde_json::Value]) -> Result<(), String> {
    if command.is_empty() {
        return Err("empty IPC command".into());
    }
    if command.len() != 2 {
        return Err(format!(
            "disallowed IPC command arity: expected 2 elements, got {}",
            command.len()
        ));
    }
    let Some(cmd) = command[0].as_str() else {
        return Err("IPC command name must be a string".into());
    };
    let Some(arg) = command[1].as_str() else {
        return Err("IPC command argument must be a string".into());
    };
    match (cmd, arg) {
        ("cycle", "pause") | ("get_property", "time-pos" | "duration" | "pause") => Ok(()),
        ("cycle", other) => Err(format!("disallowed IPC cycle target: {other}")),
        ("get_property", other) => Err(format!("disallowed IPC property: {other}")),
        (other, _) => Err(format!("disallowed IPC command: {other}")),
    }
}

fn ipc_send(path: &Path, command: &[serde_json::Value]) -> Result<serde_json::Value, String> {
    validate_ipc_command(command)?;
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

#[tauri::command(async)]
pub fn player_ipc(args: IpcArgs) -> Result<IpcResult, String> {
    validate_ipc_command(&args.command)?;
    let slot = SESSION.lock().map_err(|_| "player lock poisoned")?;
    let path = slot
        .as_ref()
        .map(|s| s.ipc_path.clone())
        .ok_or_else(|| "no active mpv session".to_string())?;
    drop(slot);
    let raw = ipc_send(&path, &args.command)?;
    Ok(IpcResult { raw })
}

#[tauri::command(async)]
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
        assert!(c.skip_args.is_empty());
    }

    #[test]
    fn captures_only_ani_skip_flags() {
        let sample = r#"
--chapters-file=/tmp/ani-skip.chapters
--script-opts=skip-skip_chapters=op
--script=/home/u/.config/mpv/scripts/skip.lua
--no-terminal
--referrer=https://example.com/
https://hls.example/index.m3u8
"#;
        let c = parse_captured_mpv_args(sample);
        assert_eq!(c.skip_args.len(), 3);
        assert!(c.skip_args.iter().all(|a| is_skip_flag(a)));
        assert_eq!(c.url.as_deref(), Some("https://hls.example/index.m3u8"));
        assert!(!is_skip_flag("--no-terminal"));
        assert!(!is_skip_flag("--input-ipc-server=/tmp/x"));
    }

    #[test]
    fn ani_target_flags() {
        let args = |t: AniTarget| {
            let mut cmd = Command::new("ani-cli");
            t.apply(&mut cmd, 7);
            cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        let sub = AniTarget {
            ani: Path::new("ani-cli"),
            query: "frieren",
            quality: "720",
            select_nth: Some(2),
            dub: false,
        };
        assert_eq!(args(sub), ["-q", "720", "-e", "7", "-S", "2"]);
        let dub = AniTarget { dub: true, select_nth: None, ..sub };
        assert_eq!(args(dub), ["-q", "720", "-e", "7", "--dub"]);
    }

    #[test]
    fn ani_cli_override_must_be_executable() {
        assert!(resolve_ani_cli(Some("/definitely/not/ani-cli")).is_err());
        let p = probe(Some("/definitely/not/ani-cli"));
        assert!(!p.ani_cli.found);
        assert!(!p.ready);
    }

    #[test]
    fn provider_read_from_ani_cli_script() {
        let script = "hianime_search() {\n:\n}\n# MAIN\nbase_api=\"https://example.to/\"\nagent=\"UA/1\"\n";
        assert_eq!(
            provider_from_script(script).unwrap(),
            Provider { kind: ProviderKind::Hianime, base: "https://example.to".into(), agent: "UA/1".into() }
        );
        let bare = provider_from_script("hianime_search() { :; }").unwrap();
        assert_eq!(bare.base, HIANIME_BASE);
        let miruro = "miruro_search() {\n:\n}\nmiruro_base=\"https://m.example/\"\nagent=\"UA/2\"\n";
        assert_eq!(
            provider_from_script(miruro).unwrap(),
            Provider { kind: ProviderKind::Miruro, base: "https://m.example".into(), agent: "UA/2".into() }
        );
        assert_eq!(provider_from_script("miruro_search() { :; }").unwrap().base, MIRURO_BASE);
        assert!(provider_from_script("allanime_search() { :; }").is_err());
    }

    const MIRURO_SEARCH: &str = concat!(
        "<script>x={type:\"data\",data:{items:[",
        "{id:\"wHWR9m4V\",external_ids:{mal:[\"52991\"],imdb:[\"tt1\"],anilist:[\"154587\"],tmdb_tv:[\"2\"]},",
        "title:{romaji:\"Sousou no Frieren\",english:\"Frieren: Beyond Journey’s End\",native:\"葬送のフリーレン\"},",
        "format:\"TV\",status:\"FINISHED\",episode_count:28,episode_counts:{raw:28,sub:28,dub:28},season:\"FALL\",season_year:2023,",
        "description:\"An elf \\\"mage\\\"\",next_airing:null},",
        "{id:\"-ZpQ_x-\",external_ids:{anilist:[\"189513\"],anisearch:[\"20398\"]},",
        "title:{romaji:\"Sousou no Frieren: ●● no Mahou Part 2\",english:null,native:\"x\"},format:\"ONA\",",
        "episode_count:6,episode_counts:{raw:6,sub:null,dub:null},season_year:2025},",
        "{id:\"noAnilist\",external_ids:{mal:[\"1\"]},title:{romaji:\"Dropped\",english:null},format:\"TV\"},",
        "{id:\"twoMal\",external_ids:{mal:[\"5\",\"6\"],anilist:[\"77\"]},title:{romaji:\"R\",english:\"\"},format:\"MOVIE\",episode_count:1}",
        "],entityItems:[],items:nope}}</script>"
    );

    #[test]
    fn parse_miruro_search_like_ani_cli() {
        let page = MIRURO_SEARCH.replace("],items:nope", "]");
        let hits = parse_miruro_search(&page);
        let rows: Vec<String> = hits
            .iter()
            .map(|h| format!("{} {}:{}:{:?}\t{}", h.index, h.anilist_id.unwrap_or(0), h.id, h.mal_id, h.title))
            .collect();
        assert_eq!(
            rows,
            vec![
                "1 154587:wHWR9m4V:Some(52991)\tFrieren: Beyond Journey’s End",
                "2 189513:-ZpQ_x-:None\tSousou no Frieren: ●● no Mahou Part 2",
                "3 77:twoMal:None\tR",
            ]
        );
        assert_eq!(hits[0].jname.as_deref(), Some("Sousou no Frieren"));
        assert_eq!((hits[0].kind.as_deref(), hits[0].episodes, hits[0].year), (Some("TV"), Some(28), Some(2023)));
        assert_eq!((hits[1].kind.as_deref(), hits[1].episodes, hits[1].year), (Some("ONA"), Some(6), Some(2025)));
        assert_eq!((hits[2].kind.as_deref(), hits[2].episodes), (Some("Movie"), Some(1)));
        assert!(parse_miruro_search("<html>nothing</html>").is_empty());
    }

    #[test]
    fn parse_miruro_watch_page() {
        let page = concat!(
            "{type:\"data\",data:{media:{id:\"wHWR\",title:{romaji:\"S\"},startDate:{year:2023,month:9,day:29},endDate:{year:2024,month:3,day:22},",
            "seasonNumber:1,seasonsData:__sveltekit_ab.defer(1),episodesData:__sveltekit_ab.defer(4),episodeNumber:1}}",
            "<script>__sveltekit_ab.resolve(1, () => [[{id:\"wHWR\",title:{romaji:\"Sousou no Frieren\",english:\"Frieren\",native:\"n\"},year:2023,seasonNumber:1,partNumber:null},",
            "{id:\"SK52\",title:{romaji:\"Sousou no Frieren 3rd Season\",english:null,native:\"n\"},year:2027,seasonNumber:3,partNumber:2}]])</script>",
            "<script>__sveltekit_ab.resolve(4, () => (function(a,b){a.id=\"1\";a.number=1;a.title=\"The Journey\\u2019s End\";a.airDate=\"2023-09-29\";",
            "b.id=\"2\";b.number=2;b.title=\"It Didn\\\"t Have\";return [{episodes:[a,b,{id:\"3\",number:3,title:\"Killing Magic\",duration:1500},",
            "{id:\"3.5\",number:3.5,title:\"Recap\"}],currentEpisode:a}]}({},{})))</script>"
        );
        assert_eq!(parse_miruro_aired(page), Some(AiredDate { year: 2023, month: 9, day: Some(29) }));
        assert_eq!(
            parse_miruro_seasons(page),
            vec![
                SeasonLink { id: "wHWR".into(), title: "Frieren".into(), label: "Season 1".into() },
                SeasonLink { id: "SK52".into(), title: "Sousou no Frieren 3rd Season".into(), label: "Season 3 Part 2".into() },
            ]
        );
        assert_eq!(
            parse_miruro_episodes(page),
            vec![
                EpisodeName { number: "1".into(), title: "The Journey’s End".into() },
                EpisodeName { number: "2".into(), title: "It Didn\"t Have".into() },
                EpisodeName { number: "3".into(), title: "Killing Magic".into() },
                EpisodeName { number: "3.5".into(), title: "Recap".into() },
            ]
        );
    }

    #[test]
    fn parse_search_like_ani_cli() {
        let page = r#"<div class="film_list">
<div class="flw-item"><div class="film-detail">
  <h3 class="film-name">
    <a href="/watch/one-piece-100" title="One Piece">One Piece</a></h3></div></div>
<div class="flw-item"><div class="film-detail"><h3 class="film-name"><a href="https://x/kaguya-sama-love-is-war-123"
   title="Kaguya-sama: Love is War &#039;&amp;&quot;">K</a></h3></div></div>
<div class="flw-item"><div class="film-detail"><p>no link</p></div></div>
</div>
<div id="main-sidebar"><div class="film-detail"><h3 class="film-name"><a href="/top-1" title="Top">T</a></h3></div></div>"#;
        assert_eq!(
            parse_search(page),
            vec![
                SearchHit {
                    index: 1,
                    id: "one-piece-100".into(),
                    title: "One Piece".into(),
                    jname: None,
                    kind: None,
                    episodes: None,
                    anilist_id: None,
                    mal_id: None,
                    year: None
                },
                SearchHit {
                    index: 2,
                    id: "kaguya-sama-love-is-war-123".into(),
                    title: "Kaguya-sama: Love is War '&\"".into(),
                    jname: None,
                    kind: None,
                    episodes: None,
                    anilist_id: None,
                    mal_id: None,
                    year: None
                },
            ]
        );
    }

    #[test]
    fn parse_search_meta() {
        let page = r#"<div class="flw-item flw-item-big"> <div class="film-poster"> <div class="tick ltr">
<div class="tick-item tick-eps">62</div> </div>
<a href="https://x/watch/hunter-x-hunter-1229" class="film-poster-ahref" title="Hunter x Hunter"></a></div>
<div class="film-detail"> <h3 class="film-name"> <a href="https://x/hunter-x-hunter-1229" title="Hunter x Hunter"
 class="dynamic-name" data-jname="Hunter x Hunter (1999)"> Hunter x Hunter </a> </h3>
<div class="fd-infor"> <span class="fdi-item">TV</span> <span class="dot"></span> <span class="fdi-item fdi-duration">23m</span> </div></div></div>
<div id="main-sidebar"></div>"#;
        let hits = parse_search(page);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "hunter-x-hunter-1229");
        assert_eq!(hits[0].jname.as_deref(), Some("Hunter x Hunter (1999)"));
        assert_eq!(hits[0].kind.as_deref(), Some("TV"));
        assert_eq!(hits[0].episodes, Some(62));
    }

    #[test]
    fn parse_season_strip() {
        let page = r#"<h2 class="cat-heading">More Seasons</h2> </div> <div class="clearfix"></div> </div>
<div class="os-list"> <a href="https://x/oshi-no-ko-675" class="os-item " title="My Star"> <div class="title">Season 1</div>
<div class="season-poster"></div> </a> <a href="https://x/oshi-no-ko-season-2-682" class="os-item active" title="My Star: Season 2">
<div class="title">Season 2</div></a> </div> <div class="clearfix"></div>"#;
        assert_eq!(
            parse_seasons(page),
            vec![
                SeasonLink { id: "oshi-no-ko-675".into(), title: "My Star".into(), label: "Season 1".into() },
                SeasonLink {
                    id: "oshi-no-ko-season-2-682".into(),
                    title: "My Star: Season 2".into(),
                    label: "Season 2".into()
                },
            ]
        );
        assert!(parse_seasons("<html>no strip</html>").is_empty());
    }

    #[test]
    fn parses_listing_episodes() {
        let list = r#"{"html":"<a class=\"ssl-item ep-item\"\n data-number=\"1\" data-id=\"9\" href=\"https://x/watch/show-1?ep=9\"><div class=\"ep-name dynamic-name\" data-jname=\"J\" title=\"Myst\u00e9rique Sign\">M</div></a><a class=\"ep-item\" data-number=\"2\" href=\"/watch/show-1?ep=10\"><div class=\"ep-name\" title=\"Live Alive\"></div></a><a class=\"ep-item\" data-number=\"1\" href=\"/watch/other-2?ep=3\"></a>"}"#;
        assert_eq!(
            parse_episode_list(list, "show-1"),
            vec![
                EpisodeName { number: "1".into(), title: "Mystérique Sign".into() },
                EpisodeName { number: "2".into(), title: "Live Alive".into() },
            ]
        );
    }

    #[test]
    fn parse_aired_dates() {
        let d = |y, m, day| Some(AiredDate { year: y, month: m, day });
        assert_eq!(
            parse_aired(r#"<span class="item-head">Aired:</span> <span class="name">Oct 5, 2026 to ?</span>"#),
            d(2026, 10, Some(5))
        );
        assert_eq!(parse_aired("Aired: <b>Apr 2009</b>"), d(2009, 4, None));
        assert_eq!(parse_aired("Aired: ?"), None);
        assert_eq!(parse_aired("no date here"), None);
    }

    /// Live: `cargo test -- --ignored live_search`.
    #[test]
    #[ignore]
    fn live_search() {
        let hits = player_search(SearchArgs { query: "one piece".into(), ani_cli_path: None }).unwrap();
        assert!(hits.iter().any(|h| h.title == "One Piece"), "{hits:?}");
    }

    #[test]
    #[ignore]
    fn live_miruro_parity() {
        let script = std::fs::read_to_string(resolve_ani_cli(None).unwrap()).unwrap();
        let func = |name: &str| {
            let at = script.find(&format!("{name}() {{")).unwrap();
            let end = script[at..].find("\n}\n").unwrap();
            script[at..at + end + 3].to_string()
        };
        let p = provider_from_script(&script).unwrap();
        assert_eq!(p.kind, ProviderKind::Miruro);
        let lib = format!(
            "die() {{ printf '%s\\n' \"$*\" >&2; exit 1; }}\ncurl_exe=curl\nagent='{}'\nmiruro_base='{}'\n{}\n{}\n",
            p.agent,
            p.base,
            func("miruro_curl"),
            func("miruro_search")
        );
        for q in ["frieren", "one piece", "attack on titan", "steins;gate", "re:zero", "kaguya-sama love is war", "oshi no ko", "gintama", "jojo's bizarre adventure", "86"] {
            let plus = q.replace(' ', "+");
            let out = Command::new("sh").arg("-c").arg(format!("{lib}miruro_search \"$1\"")).arg("sh").arg(&plus).output().unwrap();
            let theirs: Vec<String> = String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter(|l| !l.is_empty())
                .map(|l| l.split('\t').map(str::to_string).collect::<Vec<_>>().join("\t"))
                .collect();
            let ours: Vec<String> = player_search(SearchArgs { query: q.into(), ani_cli_path: None })
                .unwrap()
                .iter()
                .map(|h| format!("{}:{}:{}\t{}", h.anilist_id.unwrap(), h.id, h.mal_id.map(|m| m.to_string()).unwrap_or_default(), h.title))
                .collect();
            assert!(!theirs.is_empty(), "{q}: ani-cli found nothing");
            assert_eq!(ours, theirs, "{q}");
            let first = player_search(SearchArgs { query: q.into(), ani_cli_path: None }).unwrap().remove(0);
            let info = player_listing(SeasonsArgs { id: first.id.clone(), ani_cli_path: None }).unwrap();
            let eps = Command::new("sh")
                .arg("-c")
                .arg(format!("{lib}{}\nmiruro_episodes \"$1\"", func("miruro_episodes")))
                .arg("sh")
                .arg(format!("{}:{}:", first.anilist_id.unwrap(), first.id))
                .output()
                .unwrap();
            let theirs: Vec<String> = String::from_utf8_lossy(&eps.stdout).lines().map(str::to_string).collect();
            let ours: Vec<String> = info.episodes.iter().map(|e| e.number.clone()).collect();
            assert_eq!(ours, theirs, "{q} episodes");
            eprintln!("{q}: {} hits, ep list {} ({:?}), aired {:?}, seasons {}", String::from_utf8_lossy(&out.stdout).lines().count(), ours.len(), info.episodes.first(), info.aired, info.seasons.len());
        }
    }

    #[test]
    fn classify_blocked_stream_host() {
        let log = "\x1b[2K\x1b[1;31mConnection error: could not fetch https://hls.example.top/p/x/master.m3u8 (curl exit 60)\x1b[0m\n\x1b[2K\x1b[1;31mNo sources found for sub!\x1b[0m";
        let msg = classify_ani_cli_failure(log, 1);
        assert!(msg.contains("hls.example.top"), "{msg}");
        assert!(msg.contains("DNS filter"), "{msg}");
        let msg = classify_ani_cli_failure("Connection error: could not fetch https://a.b/ (curl exit 28)", 1);
        assert!(msg.contains("network error"), "{msg}");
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
        let d = parse_debug_output(sample).unwrap();
        assert_eq!(d.url, "https://example.com/a.m3u8");
        assert_eq!(d.subtitle_url.as_deref(), Some("https://example.com/a.vtt"));
        assert_eq!(d.quality_label.as_deref(), Some("720"));
        assert!(d.audio_url.is_none());
    }

    #[test]
    fn parse_debug_output_5_2() {
        let sample = r#"
All links:
1080p vault-7 >https://v7.example/m/a.m3u8|https://ultracloud.cc/|https://ultracloud.cc|1|https://v7.example/m/aud.m3u8|https://v7.example/a/sub.jpeg
480p icarus-3-1 >https://ic.example/m/b.m3u8|https://ultracloud.cc/|https://ultracloud.cc|1|https://ic.example/m/aud.m3u8|https://ic.example/a/sub.jpeg
360p Vid >https://hls.example/c.m3u8|https://k.example/|https://k.example|1||
Selected link:
https://ic.example/m/b.m3u8
Audio:
https://ic.example/m/aud.m3u8
Subtitles:
https://ic.example/a/sub.jpeg
"#;
        let d = parse_debug_output(sample).unwrap();
        assert_eq!(d.url, "https://ic.example/m/b.m3u8");
        assert_eq!(d.audio_url.as_deref(), Some("https://ic.example/m/aud.m3u8"));
        assert_eq!(d.subtitle_url.as_deref(), Some("https://ic.example/a/sub.jpeg"));
        assert_eq!(d.quality_label.as_deref(), Some("480p icarus-3-1"));
    }

    #[test]
    fn parse_captured_mpv_argv_5_2() {
        let sample = "--referrer=https://ultracloud.cc/\n--http-header-fields=Origin: https://ultracloud.cc\n--audio-file=https://cdn.example/aud.m3u8\n--sub-file=https://cdn.example/a/s.jpeg\n--force-media-title=Frieren Episode 1\nhttps://cdn.example/vid.m3u8\n";
        let c = parse_captured_mpv_args(sample);
        assert_eq!(c.url.as_deref(), Some("https://cdn.example/vid.m3u8"));
        assert_eq!(c.audio_url.as_deref(), Some("https://cdn.example/aud.m3u8"));
        assert_eq!(c.referrer.as_deref(), Some("https://ultracloud.cc/"));
    }

    #[test]
    fn validate_query_rejects_leading_dash_and_control_chars() {
        assert_eq!(validate_query("naruto").unwrap(), "naruto");
        assert_eq!(validate_query("  Re:ZERO -Starting Life-  ").unwrap(), "Re:ZERO -Starting Life-");
        assert_eq!(validate_query("86").unwrap(), "86");

        assert!(validate_query("").is_err());
        assert!(validate_query("   ").is_err());
        assert!(validate_query("--version").is_err());
        assert!(validate_query("-d").is_err());
        assert!(validate_query("  -q").is_err());
        assert!(validate_query("naruto\n--vlc").is_err());
        assert!(validate_query("naruto\r--vlc").is_err());
        assert!(validate_query("naruto\0").is_err());
        assert!(validate_query("naruto\x1b").is_err());
    }

    #[test]
    fn validate_quality_enforces_allowlist() {
        assert_eq!(validate_quality(None).unwrap(), "best");
        assert_eq!(validate_quality(Some("best")).unwrap(), "best");
        assert_eq!(validate_quality(Some("worst")).unwrap(), "worst");
        assert_eq!(validate_quality(Some("  BEST  ")).unwrap(), "best");
        assert_eq!(validate_quality(Some("1080")).unwrap(), "1080");
        assert_eq!(validate_quality(Some("720p")).unwrap(), "720p");
        assert_eq!(validate_quality(Some(" 720P ")).unwrap(), "720p");
        assert_eq!(validate_quality(Some("480")).unwrap(), "480");
        assert_eq!(validate_quality(Some("360p")).unwrap(), "360p");

        assert!(validate_quality(Some("")).is_err());
        assert!(validate_quality(Some("   ")).is_err());
        assert!(validate_quality(Some("p")).is_err());
        assert!(validate_quality(Some("--vlc")).is_err());
        assert!(validate_quality(Some("-U")).is_err());
        assert!(validate_quality(Some("1080pp")).is_err());
        assert!(validate_quality(Some("1080 --vlc")).is_err());
        assert!(validate_quality(Some("best\n")).is_err());
    }

    #[test]
    fn player_resolve_blocks_cli_flag_injection_before_spawning() {
        let dir = std::env::temp_dir().join(format!(
            "toki-flag-injection-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let log_path = dir.join("stub.log");
        let ani_path = dir.join("ani-cli");
        let script = format!(
            r#"#!/bin/sh
log="{}"
while [ $# -gt 0 ]; do
  case "$1" in
    -q)
      printf 'OPT_PAIR:-q=%s\n' "$2" >> "$log"
      shift 2
      ;;
    --toki-*)
      printf 'OPT_INJECTED:%s\n' "$1" >> "$log"
      shift
      ;;
    *)
      shift
      ;;
  esac
done
exit 0
"#,
            log_path.display()
        );
        std::fs::write(&ani_path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&ani_path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&ani_path, perms).unwrap();
        }

        let ani_str = ani_path.display().to_string();
        let res1 = player_resolve(ResolveArgs {
            query: "--toki-flag-marker".to_string(),
            episode: 1,
            quality: Some("best".to_string()),
            select_nth: None,
            ani_cli_path: Some(ani_str.clone()),
            skip: Some(false),
            dub: Some(false),
            resolve_id: None,
            probe_max_episode: None,
        });
        let res2 = player_resolve(ResolveArgs {
            query: "naruto".to_string(),
            episode: 1,
            quality: Some("--toki-quality-marker".to_string()),
            select_nth: None,
            ani_cli_path: Some(ani_str),
            skip: Some(false),
            dub: Some(false),
            resolve_id: None,
            probe_max_episode: None,
        });

        assert!(res1.is_err(), "expected leading-dash query to be rejected");
        assert!(res2.is_err(), "expected invalid quality to be rejected");

        let log_contents = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            !log_contents.contains("OPT_INJECTED:--toki-flag-marker"),
            "stub ani-cli should not have been invoked with injected query flag"
        );
        assert!(
            !log_contents.contains("OPT_PAIR:-q=--toki-quality-marker"),
            "stub ani-cli should not have been invoked with injected quality flag"
        );
        assert!(
            log_contents.is_empty(),
            "stub ani-cli should not have been spawned at all, got: {log_contents}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_ready_matches_required_bins() {
        let p = probe(None);
        assert_eq!(p.ready, p.ani_cli.found && p.mpv.found && p.fzf.found);
        let json = serde_json::to_value(&p).expect("serialize");
        assert!(json.get("aniCli").is_some());
        assert!(json.get("aniSkip").is_some());
        assert!(json.get("ready").is_some());
    }

    #[test]
    fn classify_timeout_and_cancel_messages() {
        assert!(classify_ani_cli_failure("timed out after 25s", 1).contains("timed out"));
        assert!(classify_ani_cli_failure("stream cancelled", 1).contains("cancelled"));
        assert!(is_definitive_capture_failure("Invalid episode number"));
        assert!(is_definitive_capture_failure("Connection error: could not fetch https://a.b/"));
        assert!(!is_definitive_capture_failure("No sources found"));
    }

    #[test]
    fn ipc_command_allowlist_accepts_safe_playback_commands() {
        let allowed = [
            vec![serde_json::json!("cycle"), serde_json::json!("pause")],
            vec![serde_json::json!("get_property"), serde_json::json!("time-pos")],
            vec![serde_json::json!("get_property"), serde_json::json!("duration")],
            vec![serde_json::json!("get_property"), serde_json::json!("pause")],
        ];
        for cmd in &allowed {
            assert!(
                validate_ipc_command(cmd).is_ok(),
                "expected allowed command to pass: {cmd:?}"
            );
        }
    }

    #[test]
    fn ipc_command_allowlist_rejects_disallowed_commands() {
        let disallowed: Vec<Vec<serde_json::Value>> = vec![
            vec![],
            vec![serde_json::json!("cycle")],
            vec![
                serde_json::json!("cycle"),
                serde_json::json!("pause"),
                serde_json::json!("up"),
            ],
            vec![
                serde_json::json!("get_property"),
                serde_json::json!("pause"),
                serde_json::json!("extra"),
            ],
            vec![
                serde_json::json!("run"),
                serde_json::json!("echo"),
                serde_json::json!("toki-ipc-marker"),
            ],
            vec![serde_json::json!("run"), serde_json::json!("id")],
            vec![
                serde_json::json!("load-script"),
                serde_json::json!("/tmp/x.lua"),
            ],
            vec![
                serde_json::json!("set_property"),
                serde_json::json!("pause"),
            ],
            vec![serde_json::json!("cycle"), serde_json::json!("mute")],
            vec![serde_json::json!("get_property"), serde_json::json!("path")],
            vec![
                serde_json::json!("get_property"),
                serde_json::json!("media-title"),
            ],
            vec![serde_json::json!("Cycle"), serde_json::json!("pause")],
            vec![
                serde_json::json!("GET_PROPERTY"),
                serde_json::json!("pause"),
            ],
            vec![
                serde_json::json!("get_property"),
                serde_json::json!("PAUSE"),
            ],
            vec![serde_json::json!("cycle "), serde_json::json!("pause")],
            vec![serde_json::json!(123), serde_json::json!("pause")],
            vec![serde_json::json!("cycle"), serde_json::json!(true)],
            vec![serde_json::json!("get_property"), serde_json::json!(null)],
            vec![
                serde_json::json!("get_property"),
                serde_json::json!(["pause"]),
            ],
            vec![
                serde_json::json!("get_property"),
                serde_json::json!({ "prop": "pause" }),
            ],
        ];
        for cmd in &disallowed {
            assert!(
                validate_ipc_command(cmd).is_err(),
                "expected disallowed command to fail: {cmd:?}"
            );
        }
    }

    #[cfg(unix)]
    fn write_test_script(name: &str, body: &str) -> (PathBuf, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "toki-player-test-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join(name);
        std::fs::write(&script, body).unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();
        (dir, script)
    }

    #[cfg(unix)]
    fn count_capture_dirs_for_episode(episode: u32) -> usize {
        let prefix = format!("toki-ani-capture-{}-{}-", std::process::id(), episode);
        std::fs::read_dir(std::env::temp_dir())
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
            .count()
    }

    #[cfg(unix)]
    #[test]
    fn hung_version_probe_times_out_cleanly() {
        let (dir, script) = write_test_script("fake-ver", "#!/bin/sh\nsleep 30\n");
        let _guard = TempDirGuard(dir);
        let started = Instant::now();
        let res = run_version_with_timeout(&script, &["-V"], Duration::from_millis(250));
        assert!(res.is_none());
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[cfg(unix)]
    #[test]
    fn hung_ani_cli_capture_times_out_and_removes_temp_dir() {
        let (dir, script) = write_test_script("fake-ani-hang", "#!/bin/sh\nsleep 30\n");
        let _guard = TempDirGuard(dir);
        let target = AniTarget {
            ani: &script,
            query: "frieren",
            quality: "best",
            select_nth: Some(1),
            dub: false,
        };
        let test_ep = 99_001;
        let started = Instant::now();
        let res = run_ani_cli_capture_with_timeout(
            target,
            test_ep,
            false,
            Duration::from_millis(300),
            None,
        );
        assert!(matches!(res, Err(RunError::TimedOut(_))), "expected timeout, got {res:?}");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(count_capture_dirs_for_episode(test_ep), 0);
    }

    #[cfg(unix)]
    #[test]
    fn cancel_resolve_aborts_wave_and_removes_temp_dir() {
        let (dir, script) = write_test_script("fake-ani-cancel", "#!/bin/sh\nsleep 30\n");
        let _guard = TempDirGuard(dir);
        let batch_id = format!("test-batch-{}", std::process::id());
        let wave_id = format!("{batch_id}:w0");
        let guard = acquire_resolve_cancel(Some(&wave_id)).unwrap();
        let cancel_batch = batch_id.clone();

        let trigger = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            player_cancel_resolve(Some(cancel_batch));
        });

        let target = AniTarget {
            ani: &script,
            query: "frieren",
            quality: "best",
            select_nth: Some(1),
            dub: false,
        };
        let test_ep = 99_002;
        let started = Instant::now();
        let res = run_ani_cli_capture_with_timeout(
            target,
            test_ep,
            false,
            Duration::from_secs(10),
            Some(guard.flag()),
        );
        let _ = trigger.join();

        assert!(matches!(res, Err(RunError::Cancelled)), "expected cancelled, got {res:?}");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(count_capture_dirs_for_episode(test_ep), 0);

        // Late-arriving wave under the already-cancelled batch must start cancelled.
        let late_guard = acquire_resolve_cancel(Some(&format!("{batch_id}:w3"))).unwrap();
        assert!(late_guard.flag().load(Ordering::Acquire));
    }

    #[cfg(unix)]
    #[test]
    fn find_max_provider_episode_succeeds_and_aborts_on_network_error_or_cancel() {
        // 1. Valid provider with 12 episodes.
        let (dir1, script1) = write_test_script(
            "fake-ani-12",
            r#"#!/bin/sh
ep=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-e" ]; then shift; ep="$1"; fi
  shift
done
if [ "$ep" -le 12 ]; then
  echo "Selected link:"
  echo "https://example.com/ep-$ep.m3u8"
else
  echo "Invalid episode" >&2
  exit 1
fi
"#,
        );
        let _g1 = TempDirGuard(dir1);
        let target1 = AniTarget {
            ani: &script1,
            query: "frieren",
            quality: "best",
            select_nth: Some(1),
            dub: false,
        };
        assert_eq!(
            find_max_provider_episode(target1, 24, None, Duration::from_secs(10)),
            Some(12)
        );

        // 2. Network error on mid probe aborts immediately instead of reporting ep 1.
        let counter_file = std::env::temp_dir().join(format!(
            "toki-max-ep-count-{}.txt",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&counter_file);
        let (dir2, script2) = write_test_script(
            "fake-ani-neterr",
            &format!(
                r#"#!/bin/sh
echo x >> "{}"
ep=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-e" ]; then shift; ep="$1"; fi
  shift
done
if [ "$ep" = "1" ]; then
  echo "Selected link:"
  echo "https://example.com/ep-1.m3u8"
elif [ "$ep" = "24" ]; then
  echo "Invalid episode" >&2
  exit 1
else
  echo "Connection error: could not fetch https://a.b/ (curl exit 28)" >&2
  exit 1
fi
"#,
                counter_file.display()
            ),
        );
        let _g2 = TempDirGuard(dir2);
        let target2 = AniTarget {
            ani: &script2,
            query: "frieren",
            quality: "best",
            select_nth: Some(1),
            dub: false,
        };
        assert_eq!(
            find_max_provider_episode(target2, 24, None, Duration::from_secs(10)),
            None
        );
        let calls = std::fs::read_to_string(&counter_file)
            .unwrap_or_default()
            .lines()
            .count();
        let _ = std::fs::remove_file(&counter_file);
        assert_eq!(calls, 3, "should stop immediately on network error (ep 1, ep 24, mid=12)");

        // 3. Cancellation aborts immediately without spawning.
        let cancelled = AtomicBool::new(true);
        assert_eq!(
            find_max_provider_episode(target1, 24, Some(&cancelled), Duration::from_secs(10)),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn player_ipc_enforces_allowlist_against_mock_socket() {
        use std::os::unix::net::UnixListener;
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        // Disallowed commands must fail validation before checking SESSION.
        let no_session_err = player_ipc(IpcArgs {
            command: vec![
                serde_json::json!("run"),
                serde_json::json!("echo"),
                serde_json::json!("toki-ipc-marker"),
            ],
        })
        .unwrap_err();
        assert!(
            no_session_err.contains("disallowed"),
            "expected allowlist error before session check, got: {no_session_err}"
        );

        let sock_path = std::env::temp_dir().join(format!(
            "toki-ipc-test-{}-{}.sock",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_file(&sock_path);

        let listener = UnixListener::bind(&sock_path).expect("bind mock mpv socket");
        listener
            .set_nonblocking(true)
            .expect("set nonblocking listener");

        let received: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let received_srv = Arc::clone(&received);
        let stop_srv = Arc::clone(&stop_flag);

        let server = std::thread::spawn(move || {
            while !stop_srv.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let mut reader = BufReader::new(stream.try_clone().unwrap());
                        let mut line = String::new();
                        if reader.read_line(&mut line).is_ok() && !line.is_empty() {
                            received_srv.lock().unwrap().push(line.trim().to_string());
                            let _ = stream
                                .write_all(b"{\"data\":false,\"error\":\"success\"}\n");
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        struct Cleanup {
            stop_flag: Arc<AtomicBool>,
            sock_path: PathBuf,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                self.stop_flag.store(true, Ordering::Relaxed);
                if let Ok(mut slot) = SESSION.lock() {
                    kill_session_locked(&mut slot);
                }
                let _ = std::fs::remove_file(&self.sock_path);
            }
        }
        let _cleanup = Cleanup {
            stop_flag: Arc::clone(&stop_flag),
            sock_path: sock_path.clone(),
        };

        let child = Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn dummy child");
        {
            let mut slot = SESSION.lock().unwrap();
            kill_session_locked(&mut slot);
            *slot = Some(LiveSession {
                child,
                ipc_path: sock_path.clone(),
            });
        }

        let safe_res = player_ipc(IpcArgs {
            command: vec![serde_json::json!("get_property"), serde_json::json!("pause")],
        });
        assert!(safe_res.is_ok(), "safe command failed: {safe_res:?}");
        assert_eq!(safe_res.unwrap().raw["error"], "success");

        let cycle_res = player_ipc(IpcArgs {
            command: vec![serde_json::json!("cycle"), serde_json::json!("pause")],
        });
        assert!(cycle_res.is_ok(), "cycle pause failed: {cycle_res:?}");

        let dangerous_res = player_ipc(IpcArgs {
            command: vec![
                serde_json::json!("run"),
                serde_json::json!("echo"),
                serde_json::json!("toki-ipc-marker"),
            ],
        });
        assert!(dangerous_res.is_err());

        let load_script_res = ipc_send(
            &sock_path,
            &[
                serde_json::json!("load-script"),
                serde_json::json!("/tmp/x.lua"),
            ],
        );
        assert!(load_script_res.is_err());

        stop_flag.store(true, Ordering::Relaxed);
        let _ = server.join();

        let seen = received.lock().unwrap();
        assert_eq!(seen.len(), 2, "only allowlisted commands should reach socket: {seen:?}");
        assert!(seen.iter().all(|l| !l.contains("run") && !l.contains("load-script")));
    }
}
