//! On-device taste model for discovery: EmbeddingGemma 2 (text-only, q8 ONNX)
//! run through ONNX Runtime. Nothing heavy is bundled — setup downloads pinned,
//! hash-checked files into app data and the runtime is loaded dynamically.
//! Vectors are cached on disk by text hash, so each show is embedded once.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager};

const DIM: usize = 768;
/// Synopses are short; 192 tokens keeps the premise and halves the cost of 512.
const MAX_TOKENS: usize = 192;
const BATCH: usize = 16;
/// Cache entries kept (≈3 KB each) — the user's list plus months of candidates.
const MAX_CACHED: usize = 10_000;

struct Asset {
    url: &'static str,
    name: &'static str,
    size: u64,
    sha256: &'static str,
}

/// Pinned revision of onnx-community/embeddinggemma-2-ONNX (Apache 2.0).
const MODEL_DIR: &str = "embeddinggemma-2-q8-daa72c5";
const MODEL_FILES: &[Asset] = &[
    Asset {
        url: "https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/onnx/model_quantized.onnx",
        name: "model_quantized.onnx",
        size: 495_165,
        sha256: "d06edd601f851c633a2519304cbeb8dc6170d7ceb61b436625c17fb9b6e74953",
    },
    Asset {
        url: "https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/onnx/model_quantized.onnx_data",
        name: "model_quantized.onnx_data",
        size: 313_724_928,
        sha256: "278a7ff1248c3618e4bd11a607fc54f7bdc7778854230f3956d3f86bd9db4f3b",
    },
    Asset {
        url: "https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/tokenizer.json",
        name: "tokenizer.json",
        size: 32_170_510,
        sha256: "4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4",
    },
];

/// Microsoft's official ONNX Runtime release for this platform; `entry` is the
/// library inside the archive, saved as `lib`.
struct Runtime {
    archive: Asset,
    entry: &'static str,
    lib: &'static str,
}

const RUNTIME_DIR: &str = "onnxruntime-1.28.3";

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
static RUNTIME: Option<Runtime> = Some(Runtime {
    archive: Asset {
        url: "https://github.com/microsoft/onnxruntime/releases/download/v1.28.3/onnxruntime-linux-x64-1.28.3.tgz",
        name: "onnxruntime-linux-x64-1.28.3.tgz",
        size: 9_130_098,
        sha256: "db14e4863bd37893fc59729d986ab2a0d043d10b7d44da1913c4982b7e3d009c",
    },
    entry: "onnxruntime-linux-x64-1.28.3/lib/libonnxruntime.so.1.28.3",
    lib: "libonnxruntime.so",
});

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
static RUNTIME: Option<Runtime> = Some(Runtime {
    archive: Asset {
        url: "https://github.com/microsoft/onnxruntime/releases/download/v1.28.3/onnxruntime-linux-aarch64-1.28.3.tgz",
        name: "onnxruntime-linux-aarch64-1.28.3.tgz",
        size: 8_123_797,
        sha256: "6c6b1ae96d7b0be9f555092857c6a4f2b0b5587a5298d732d9e52e8253038ce7",
    },
    entry: "onnxruntime-linux-aarch64-1.28.3/lib/libonnxruntime.so.1.28.3",
    lib: "libonnxruntime.so",
});

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
static RUNTIME: Option<Runtime> = Some(Runtime {
    archive: Asset {
        url: "https://github.com/microsoft/onnxruntime/releases/download/v1.28.3/onnxruntime-osx-arm64-1.28.3.tgz",
        name: "onnxruntime-osx-arm64-1.28.3.tgz",
        size: 33_057_743,
        sha256: "c436bd9f47dbce6f6311ccc21de97f829b3c862c09d24aa321958cb72f0a1d32",
    },
    entry: "onnxruntime-osx-arm64-1.28.3/lib/libonnxruntime.1.28.3.dylib",
    lib: "libonnxruntime.dylib",
});

#[cfg(all(windows, target_arch = "x86_64"))]
static RUNTIME: Option<Runtime> = Some(Runtime {
    archive: Asset {
        url: "https://github.com/microsoft/onnxruntime/releases/download/v1.28.3/onnxruntime-win-x64-1.28.3.zip",
        name: "onnxruntime-win-x64-1.28.3.zip",
        size: 78_606_946,
        sha256: "1d6fab48e85f948436af7c8c971d2c145cf224e2c444755dec894f8b0de11a83",
    },
    entry: "onnxruntime-win-x64-1.28.3/lib/onnxruntime.dll",
    lib: "onnxruntime.dll",
});

#[cfg(not(any(
    all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")),
    all(target_os = "macos", target_arch = "aarch64"),
    all(windows, target_arch = "x86_64"),
)))]
static RUNTIME: Option<Runtime> = None;

static INSTALLING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);
/// Evict the resident ONNX engine after this idle period to reclaim RAM.
const ENGINE_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

struct EmbedderState {
    cache: Option<(PathBuf, Cache)>,
    engine: Option<(PathBuf, Engine)>,
    engine_gen: u64,
}

impl EmbedderState {
    const fn new() -> Self {
        Self {
            cache: None,
            engine: None,
            engine_gen: 0,
        }
    }
}

/// Serialises embedding runs and keeps the decoded vector cache and ONNX engine resident.
static EMBED_STATE: Mutex<EmbedderState> = Mutex::new(EmbedderState::new());
/// ONNX Runtime can only be initialised once per process.
static ORT_READY: OnceLock<()> = OnceLock::new();

fn clear_engine_if_gen(state: &mut EmbedderState, gen: u64) -> bool {
    if state.engine_gen == gen {
        state.engine = None;
        true
    } else {
        false
    }
}

fn spawn_engine_eviction(gen: u64, timeout: Duration) {
    std::thread::spawn(move || {
        std::thread::sleep(timeout);
        let mut state = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
        clear_engine_if_gen(&mut state, gen);
    });
}

#[derive(Clone, Serialize)]
pub struct Progress {
    done: u64,
    total: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedderStatus {
    /// False where Microsoft ships no ONNX Runtime build (e.g. Intel Macs).
    supported: bool,
    installed: bool,
    /// Bytes still to download (0 once installed).
    download_bytes: u64,
    installing: bool,
}

fn models_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("models"))
        .map_err(|e| format!("No app data folder: {e}"))
}

fn runtime() -> Result<&'static Runtime, String> {
    RUNTIME
        .as_ref()
        .ok_or_else(|| "The taste model isn't available on this platform".to_string())
}

/// Final files are only renamed into place after their hash checks out, so a
/// file of the right size is a finished one.
fn model_file_ready(dir: &Path, a: &Asset) -> bool {
    fs::metadata(dir.join(MODEL_DIR).join(a.name)).is_ok_and(|m| m.len() == a.size)
}

fn runtime_ready(dir: &Path, rt: &Runtime) -> bool {
    dir.join(RUNTIME_DIR).join(rt.lib).is_file()
}

fn remaining(dir: &Path, rt: &Runtime) -> (u64, Vec<&'static Asset>) {
    let mut bytes = 0;
    let mut todo = Vec::new();
    for a in MODEL_FILES {
        if !model_file_ready(dir, a) {
            bytes += a.size;
            todo.push(a);
        }
    }
    if !runtime_ready(dir, rt) {
        bytes += rt.archive.size;
    }
    (bytes, todo)
}

#[tauri::command]
pub fn embedder_status(app: AppHandle) -> Result<EmbedderStatus, String> {
    let installing = INSTALLING.load(Ordering::SeqCst);
    let Ok(rt) = runtime() else {
        return Ok(EmbedderStatus { supported: false, installed: false, download_bytes: 0, installing });
    };
    let (download_bytes, _) = remaining(&models_dir(&app)?, rt);
    Ok(EmbedderStatus { supported: true, installed: download_bytes == 0, download_bytes, installing })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Stream `a` to `dest`, checking size + SHA-256 before it lands.
fn download(a: &Asset, dest: &Path, on_bytes: &mut dyn FnMut(u64)) -> Result<(), String> {
    let part = PathBuf::from(format!("{}.part", dest.display()));
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(60))
        .build();
    let resp = agent
        .get(a.url)
        .call()
        .map_err(|e| format!("Couldn't download {}: {e}", a.name))?;
    let mut reader = resp.into_reader();
    let mut file = fs::File::create(&part).map_err(|e| format!("Couldn't save {}: {e}", a.name))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut written = 0u64;
    let result = loop {
        if CANCEL.load(Ordering::SeqCst) {
            break Err("Download cancelled".to_string());
        }
        let n = match reader.read(&mut buf) {
            Ok(0) => break Ok(()),
            Ok(n) => n,
            Err(e) => break Err(format!("Download of {} was interrupted: {e}", a.name)),
        };
        if let Err(e) = file.write_all(&buf[..n]) {
            break Err(format!("Couldn't save {}: {e}", a.name));
        }
        hasher.update(&buf[..n]);
        written += n as u64;
        on_bytes(n as u64);
    };
    drop(file);
    let result = result.and_then(|()| {
        if written != a.size || hex(&hasher.finalize()) != a.sha256 {
            Err(format!("{} didn't match the expected file — try again", a.name))
        } else {
            fs::rename(&part, dest).map_err(|e| format!("Couldn't save {}: {e}", a.name))
        }
    });
    if result.is_err() {
        let _ = fs::remove_file(&part);
    }
    result
}

/// Copy one library out of the ONNX Runtime archive (.tgz, or .zip on Windows).
fn extract_lib(archive: &Path, entry: &str, dest: &Path) -> Result<(), String> {
    let err = |e: &dyn std::fmt::Display| format!("Couldn't unpack ONNX Runtime: {e}");
    let part = PathBuf::from(format!("{}.part", dest.display()));
    let mut out = fs::File::create(&part).map_err(|e| err(&e))?;
    let file = fs::File::open(archive).map_err(|e| err(&e))?;
    if archive.extension().is_some_and(|x| x == "zip") {
        let mut zip = zip::ZipArchive::new(file).map_err(|e| err(&e))?;
        let mut lib = zip.by_name(entry).map_err(|e| err(&e))?;
        io::copy(&mut lib, &mut out).map_err(|e| err(&e))?;
    } else {
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(file));
        let mut found = false;
        for item in tar.entries().map_err(|e| err(&e))? {
            let mut item = item.map_err(|e| err(&e))?;
            if item.path().map_err(|e| err(&e))?.to_string_lossy() == entry {
                io::copy(&mut item, &mut out).map_err(|e| err(&e))?;
                found = true;
                break;
            }
        }
        if !found {
            return Err(err(&format!("{entry} missing from archive")));
        }
    }
    drop(out);
    fs::rename(&part, dest).map_err(|e| err(&e))
}

fn install(dir: &Path, on_progress: &mut dyn FnMut(Progress)) -> Result<(), String> {
    let rt = runtime()?;
    fs::create_dir_all(dir.join(MODEL_DIR)).map_err(|e| e.to_string())?;
    fs::create_dir_all(dir.join(RUNTIME_DIR)).map_err(|e| e.to_string())?;
    let (total, todo) = remaining(dir, rt);
    on_progress(Progress { done: 0, total });

    let mut done = 0u64;
    let mut reported = 0u64;
    let mut on_bytes = |n: u64| {
        done += n;
        // ~1 MB steps: smooth enough for a progress bar, light on IPC.
        if done - reported >= 1 << 20 || done == total {
            reported = done;
            on_progress(Progress { done, total });
        }
    };

    if !runtime_ready(dir, rt) {
        let archive = dir.join(rt.archive.name);
        download(&rt.archive, &archive, &mut on_bytes)?;
        let result = extract_lib(&archive, rt.entry, &dir.join(RUNTIME_DIR).join(rt.lib));
        let _ = fs::remove_file(&archive);
        result?;
    }
    for a in todo {
        download(a, &dir.join(MODEL_DIR).join(a.name), &mut on_bytes)?;
    }
    Ok(())
}

/// Download whatever is missing, reporting bytes on `on_progress`.
#[tauri::command(async)]
pub fn embedder_install(app: AppHandle, on_progress: Channel<Progress>) -> Result<(), String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("Already downloading".into());
    }
    CANCEL.store(false, Ordering::SeqCst);
    let result = models_dir(&app).and_then(|dir| {
        install(&dir, &mut |p| {
            let _ = on_progress.send(p);
        })
    });
    INSTALLING.store(false, Ordering::SeqCst);
    result
}

#[tauri::command]
pub fn embedder_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

fn remove_models(dir: &Path) -> Result<(), String> {
    CANCEL.store(true, Ordering::SeqCst);
    let mut state = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
    state.engine = None;
    state.cache = None;
    state.engine_gen = state.engine_gen.wrapping_add(1);
    if dir.join(MODEL_DIR).exists() {
        fs::remove_dir_all(dir.join(MODEL_DIR)).map_err(|e| format!("Couldn't remove the model: {e}"))?;
    }
    let _ = fs::remove_file(cache_path(dir));
    // Windows can't delete a DLL that's loaded; it's tiny, leave it until next launch.
    let _ = fs::remove_dir_all(dir.join(RUNTIME_DIR));
    Ok(())
}

/// Delete the model, runtime and cached vectors (Settings → Discovery).
#[tauri::command(async)]
pub fn embedder_remove(app: AppHandle) -> Result<(), String> {
    CANCEL.store(true, Ordering::SeqCst);
    remove_models(&models_dir(&app)?)
}

// ─── Vector cache ───────────────────────────────────────────────────────────

const CACHE_MAGIC: &[u8; 8] = b"TOKIEMB1";
const CACHE_RECORD_BYTES: usize = 16 + DIM * 4;
type Key = [u8; 16];

fn cache_path(dir: &Path) -> PathBuf {
    dir.join(format!("{MODEL_DIR}.vectors"))
}

fn text_key(text: &str) -> Key {
    let digest = Sha256::digest(text.as_bytes());
    let mut key = [0u8; 16];
    key.copy_from_slice(&digest[..16]);
    key
}

/// Insertion-ordered so trimming drops the oldest vectors first.
#[derive(Default)]
struct Cache {
    map: HashMap<Key, Vec<f32>>,
    order: Vec<Key>,
}

impl Cache {
    fn decode(bytes: &[u8]) -> Self {
        let mut cache = Cache::default();
        if bytes.len() < 8 || &bytes[..8] != CACHE_MAGIC {
            return cache;
        }
        for chunk in bytes[8..].as_chunks::<CACHE_RECORD_BYTES>().0 {
            let mut key = [0u8; 16];
            key.copy_from_slice(&chunk[..16]);
            let vec = chunk[16..].as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
            cache.insert(key, vec);
        }
        cache
    }

    fn encode(&self) -> Vec<u8> {
        let keep = &self.order[self.order.len().saturating_sub(MAX_CACHED)..];
        let mut out = Vec::with_capacity(8 + keep.len() * CACHE_RECORD_BYTES);
        out.extend_from_slice(CACHE_MAGIC);
        for key in keep {
            out.extend_from_slice(key);
            for v in &self.map[key] {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
        out
    }

    fn insert(&mut self, key: Key, vec: Vec<f32>) {
        if self.map.insert(key, vec).is_none() {
            self.order.push(key);
        }
    }

    fn trim(&mut self) {
        if self.order.len() > MAX_CACHED {
            let excess = self.order.len() - MAX_CACHED;
            for key in self.order.drain(..excess) {
                self.map.remove(&key);
            }
        }
    }

    fn load(path: &Path) -> Self {
        fs::read(path).map(|b| Self::decode(&b)).unwrap_or_default()
    }

    fn save(&self, path: &Path) -> Result<(), String> {
        let part = PathBuf::from(format!("{}.part", path.display()));
        fs::write(&part, self.encode()).map_err(|e| e.to_string())?;
        fs::rename(&part, path).map_err(|e| e.to_string())
    }

    /// Append only `keys` to an existing, valid, record-aligned cache file.
    /// Returns `Ok(true)` if appended, or `Ok(false)` if the file is missing,
    /// has a bad header, or has an unaligned length.
    fn append(&self, path: &Path, keys: &[Key]) -> Result<bool, String> {
        if keys.is_empty() {
            return Ok(true);
        }
        let mut file = match fs::OpenOptions::new().read(true).append(true).open(path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.to_string()),
        };
        let len = file.metadata().map_err(|e| e.to_string())?.len();
        if len < CACHE_MAGIC.len() as u64 {
            return Ok(false);
        }
        let mut magic = [0u8; 8];
        file.read_exact(&mut magic).map_err(|e| e.to_string())?;
        if &magic != CACHE_MAGIC || (len - 8) % (CACHE_RECORD_BYTES as u64) != 0 {
            return Ok(false);
        }
        let mut buf = Vec::with_capacity(keys.len() * CACHE_RECORD_BYTES);
        for key in keys {
            buf.extend_from_slice(key);
            for v in &self.map[key] {
                buf.extend_from_slice(&v.to_le_bytes());
            }
        }
        file.write_all(&buf).map_err(|e| e.to_string())?;
        Ok(true)
    }

    fn persist(&mut self, path: &Path, new_keys: &[Key]) -> Result<(), String> {
        if new_keys.is_empty() {
            return Ok(());
        }
        if self.order.len() <= MAX_CACHED {
            if self.append(path, new_keys)? {
                return Ok(());
            }
            return self.save(path);
        }
        self.trim();
        self.save(path)
    }
}

// ─── Inference ──────────────────────────────────────────────────────────────

struct Engine {
    tokenizer: tokenizers::Tokenizer,
    session: ort::session::Session,
}

impl Engine {
    fn load(dir: &Path) -> Result<Self, String> {
        let rt = runtime()?;
        if ORT_READY.get().is_none() {
            let lib = dir.join(RUNTIME_DIR).join(rt.lib);
            let _ = ort::init_from(&lib)
                .map_err(|e| format!("Couldn't load ONNX Runtime: {e}"))?
                .commit();
            let _ = ORT_READY.set(());
        }
        let model = dir.join(MODEL_DIR);
        let mut tokenizer = tokenizers::Tokenizer::from_file(model.join("tokenizer.json"))
            .map_err(|e| format!("Couldn't load the tokenizer: {e}"))?;
        tokenizer
            .with_truncation(Some(tokenizers::TruncationParams {
                max_length: MAX_TOKENS,
                ..Default::default()
            }))
            .map_err(|e| e.to_string())?;
        let err = |e: &dyn std::fmt::Display| format!("Couldn't load the taste model: {e}");
        let session = ort::session::Session::builder()
            .map_err(|e| err(&e))?
            .with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level3)
            .map_err(|e| err(&e))?
            .commit_from_file(model.join("model_quantized.onnx"))
            .map_err(|e| err(&e))?;
        Ok(Engine { tokenizer, session })
    }

    /// Normalised 768-d sentence embeddings, one per encoding.
    fn run(&mut self, batch: &[tokenizers::Encoding]) -> Result<Vec<Vec<f32>>, String> {
        use ort::value::Tensor;
        let len = batch.iter().map(|e| e.get_ids().len()).max().unwrap_or(1);
        let mut ids = Vec::with_capacity(batch.len() * len);
        let mut mask = Vec::with_capacity(batch.len() * len);
        for e in batch {
            let n = e.get_ids().len();
            ids.extend(e.get_ids().iter().map(|&i| i as i64));
            ids.extend(std::iter::repeat_n(0i64, len - n));
            mask.extend(std::iter::repeat_n(1i64, n));
            mask.extend(std::iter::repeat_n(0i64, len - n));
        }
        let err = |e: ort::Error| format!("Embedding failed: {e}");
        let shape = [batch.len(), len];
        // Text only: the image/video/audio slots get zero-length features.
        let none = || Tensor::from_array(([0usize, 512], Vec::<f32>::new()));
        let out = self
            .session
            .run(ort::inputs! {
                "input_ids" => Tensor::from_array((shape, ids)).map_err(err)?,
                "attention_mask" => Tensor::from_array((shape, mask)).map_err(err)?,
                "image_features" => none().map_err(err)?,
                "video_features" => none().map_err(err)?,
                "audio_features" => none().map_err(err)?,
            })
            .map_err(err)?;
        let (_, data) = out["sentence_embedding"].try_extract_tensor::<f32>().map_err(err)?;
        Ok(data.as_chunks::<DIM>().0.iter().map(|c| c.to_vec()).collect())
    }
}

/// Embed `texts` (already in EmbeddingGemma's `title: … | text: …` / `task: …`
/// format). Returns the vectors as little-endian f32s, `DIM` per text, in order;
/// `on_progress` counts texts that actually needed the model (cache misses).
#[tauri::command(async)]
pub fn embedder_embed(app: AppHandle, texts: Vec<String>, on_progress: Channel<Progress>) -> Result<Response, String> {
    let dir = models_dir(&app)?;
    let bytes = embed(&dir, &texts, &mut |p| {
        let _ = on_progress.send(p);
    })?;
    Ok(Response::new(bytes))
}

fn embed(dir: &Path, texts: &[String], on_progress: &mut dyn FnMut(Progress)) -> Result<Vec<u8>, String> {
    let mut evict_gen: Option<u64> = None;
    let result = (|| -> Result<Vec<u8>, String> {
        let mut state = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
        let EmbedderState {
            cache: cache_slot,
            engine: engine_slot,
            engine_gen,
        } = &mut *state;
        let path = cache_path(dir);
        let cache = match &mut *cache_slot {
            Some((cached_dir, cache)) if cached_dir == dir => cache,
            slot => &mut slot.insert((dir.to_path_buf(), Cache::load(&path))).1,
        };

        let keys: Vec<Key> = texts.iter().map(|t| text_key(t)).collect();
        let mut seen = std::collections::HashSet::new();
        let misses: Vec<usize> = (0..texts.len())
            .filter(|&i| !cache.map.contains_key(&keys[i]) && seen.insert(keys[i]))
            .collect();

        let mut new_keys = Vec::with_capacity(misses.len());
        if !misses.is_empty() {
            let total = misses.len() as u64;
            on_progress(Progress { done: 0, total });
            let engine = match engine_slot {
                Some((engine_dir, engine)) if engine_dir == dir => engine,
                slot => {
                    *slot = None;
                    let loaded = Engine::load(dir)?;
                    &mut slot.insert((dir.to_path_buf(), loaded)).1
                }
            };
            *engine_gen = engine_gen.wrapping_add(1);
            evict_gen = Some(*engine_gen);

            let mut encoded: Vec<(usize, tokenizers::Encoding)> = misses
                .iter()
                .map(|&i| engine.tokenizer.encode(texts[i].as_str(), true).map(|e| (i, e)))
                .collect::<Result<_, _>>()
                .map_err(|e| format!("Couldn't tokenize: {e}"))?;
            // Similar lengths per batch = less padding = faster.
            encoded.sort_by_key(|(_, e)| e.get_ids().len());
            let mut done = 0u64;
            let mut computed = Vec::with_capacity(misses.len());
            for chunk in encoded.chunks(BATCH) {
                let batch: Vec<_> = chunk.iter().map(|(_, e)| e.clone()).collect();
                for ((i, _), vec) in chunk.iter().zip(engine.run(&batch)?) {
                    computed.push((keys[*i], vec));
                }
                done += chunk.len() as u64;
                on_progress(Progress { done, total });
            }
            for (key, vec) in computed {
                cache.insert(key, vec);
                new_keys.push(key);
            }
        }

        // Assemble output before trimming so requested keys stay available even if evicted.
        let mut out = Vec::with_capacity(texts.len() * DIM * 4);
        for key in &keys {
            for v in &cache.map[key] {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }

        if let Err(e) = cache.persist(&path, &new_keys) {
            *cache_slot = None;
            return Err(e);
        }
        Ok(out)
    })();

    if let Some(gen) = evict_gen {
        spawn_engine_eviction(gen, ENGINE_IDLE_TIMEOUT);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_round_trips_and_trims_oldest() {
        let mut cache = Cache::default();
        for i in 0..(MAX_CACHED + 3) {
            let mut key = [0u8; 16];
            key[..8].copy_from_slice(&(i as u64).to_le_bytes());
            cache.insert(key, vec![i as f32; DIM]);
        }
        let back = Cache::decode(&cache.encode());
        assert_eq!(back.order.len(), MAX_CACHED);
        assert_eq!(back.map[&back.order[0]][0], 3.0);
        assert_eq!(back.map[&back.order[MAX_CACHED - 1]][DIM - 1], (MAX_CACHED + 2) as f32);
    }

    #[test]
    fn cache_ignores_foreign_files() {
        assert!(Cache::decode(b"not a cache").map.is_empty());
        assert!(Cache::decode(&[]).map.is_empty());
    }

    #[test]
    fn keys_depend_on_text() {
        assert_eq!(text_key("a"), text_key("a"));
        assert_ne!(text_key("a"), text_key("b"));
    }

    /// Real download + inference into a temp dir (~360 MB):
    /// `cargo test --lib embedder -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn installs_and_embeds() {
        let dir = std::env::temp_dir().join("toki-embedder-test");
        let mut last = 0;
        install(&dir, &mut |p| {
            if p.done * 10 / p.total.max(1) != last {
                last = p.done * 10 / p.total.max(1);
                eprintln!("download {}/{} MB", p.done >> 20, p.total >> 20);
            }
        })
        .unwrap();
        let _ = fs::remove_file(cache_path(&dir));
        {
            let mut state = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
            state.cache = None;
            state.engine = None;
        }
        let texts: Vec<String> = [
            "title: Steins;Gate | text: A self-proclaimed mad scientist discovers a way to send messages to the past.",
            "title: ERASED | text: A man is sent back in time to his childhood to prevent a string of kidnappings.",
            "title: K-On! | text: Four high school girls join the light music club and drink a lot of tea.",
            "task: search result | query: time travel",
        ]
        .map(String::from)
        .to_vec();
        let start = std::time::Instant::now();
        let bytes = embed(&dir, &texts, &mut |_| {}).unwrap();
        eprintln!("embedded {} texts in {:?}", texts.len(), start.elapsed());
        let v: Vec<Vec<f32>> = bytes
            .as_chunks::<{ DIM * 4 }>()
            .0
            .iter()
            .map(|c| c.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect())
            .collect();
        let dot = |a: &[f32], b: &[f32]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>();
        let (sg, erased, kon) = (dot(&v[3], &v[0]), dot(&v[3], &v[1]), dot(&v[3], &v[2]));
        eprintln!("time travel → Steins;Gate {sg:.3}, ERASED {erased:.3}, K-On! {kon:.3}");
        assert!((dot(&v[0], &v[0]) - 1.0).abs() < 1e-3, "vectors are normalised");
        assert!(sg > kon && erased > kon);
        // Second call is served from the cache.
        let mut misses = 0;
        let hit_start = std::time::Instant::now();
        let cached = embed(&dir, &texts, &mut |p| misses = p.total).unwrap();
        let hit_elapsed = hit_start.elapsed();
        assert_eq!(cached, bytes);
        assert_eq!(misses, 0);
        eprintln!("warm cache-hit ({} texts) in {:?}", texts.len(), hit_elapsed);
        // Single-miss call with a new text.
        let extra = vec!["title: Madoka Magica | text: A girl makes a wish and uncovers a repeating time loop.".to_string()];
        let mut miss_count = 0;
        let miss_start = std::time::Instant::now();
        let extra_bytes = embed(&dir, &extra, &mut |p| miss_count = p.total).unwrap();
        let miss_elapsed = miss_start.elapsed();
        assert_eq!(miss_count, 1);
        assert_eq!(extra_bytes.len(), DIM * 4);
        eprintln!(
            "single-miss in {:?} (bytes sha256={}, extra sha256={})",
            miss_elapsed,
            hex(&Sha256::digest(&bytes)),
            hex(&Sha256::digest(&extra_bytes)),
        );
    }

    #[test]
    fn manifest_is_pinned() {
        for a in MODEL_FILES {
            assert!(a.url.contains("/resolve/daa72c5"), "{} must be pinned to a revision", a.name);
            assert_eq!(a.sha256.len(), 64);
        }
    }

    static TEST_STATE_LOCK: Mutex<()> = Mutex::new(());

    fn make_temp_dir(name: &str) -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "toki-embedder-unit-{name}-{}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn synth_key(i: u64) -> Key {
        let mut key = [0u8; 16];
        key[..8].copy_from_slice(&i.to_le_bytes());
        key
    }

    #[test]
    fn cache_append_matches_save_byte_for_byte() {
        let dir = make_temp_dir("append-parity");
        let appended_path = dir.join("appended.vectors");
        let saved_path = dir.join("saved.vectors");

        let mut cache = Cache::default();
        for i in 0..5u64 {
            cache.insert(synth_key(i), vec![i as f32; DIM]);
        }
        cache.save(&appended_path).unwrap();

        let mut new_keys = Vec::new();
        for i in 5..9u64 {
            let k = synth_key(i);
            cache.insert(k, vec![(i as f32) * 0.5; DIM]);
            new_keys.push(k);
        }
        assert!(cache.append(&appended_path, &new_keys).unwrap());
        cache.save(&saved_path).unwrap();

        assert_eq!(fs::read(&appended_path).unwrap(), fs::read(&saved_path).unwrap());
        let reloaded = Cache::load(&appended_path);
        assert_eq!(reloaded.order.len(), 9);
        assert_eq!(reloaded.map[&synth_key(8)][0], 4.0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_persist_falls_back_on_missing_bad_magic_or_misaligned_file() {
        let dir = make_temp_dir("append-fallback");
        let mut cache = Cache::default();
        let k0 = synth_key(0);
        let k1 = synth_key(1);
        cache.insert(k0, vec![1.0; DIM]);
        cache.insert(k1, vec![2.0; DIM]);

        // Missing file -> append returns Ok(false), persist rewrites full file.
        let missing = dir.join("missing.vectors");
        assert!(!cache.append(&missing, &[k1]).unwrap());
        cache.persist(&missing, &[k1]).unwrap();
        assert_eq!(fs::read(&missing).unwrap(), cache.encode());

        // Bad magic -> append returns Ok(false), persist rewrites full file.
        let bad_magic = dir.join("bad_magic.vectors");
        fs::write(&bad_magic, b"BADMAGIC12345678").unwrap();
        assert!(!cache.append(&bad_magic, &[k1]).unwrap());
        cache.persist(&bad_magic, &[k1]).unwrap();
        assert_eq!(fs::read(&bad_magic).unwrap(), cache.encode());

        // Misaligned length (truncated mid-record) -> append returns Ok(false), persist rewrites.
        let misaligned = dir.join("misaligned.vectors");
        let mut bytes = Vec::from(&CACHE_MAGIC[..]);
        bytes.extend_from_slice(&[0u8; 27]);
        fs::write(&misaligned, &bytes).unwrap();
        assert!(!cache.append(&misaligned, &[k1]).unwrap());
        cache.persist(&misaligned, &[k1]).unwrap();
        assert_eq!(fs::read(&misaligned).unwrap(), cache.encode());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_trim_and_eviction_safety() {
        let dir = make_temp_dir("eviction-safety");
        let path = dir.join("trim.vectors");

        let mut cache = Cache::default();
        for i in 0..MAX_CACHED as u64 {
            cache.insert(synth_key(i), vec![i as f32; DIM]);
        }
        cache.save(&path).unwrap();

        // Insert 3 more keys to exceed MAX_CACHED.
        let mut new_keys = Vec::new();
        for i in MAX_CACHED as u64..(MAX_CACHED as u64 + 3) {
            let k = synth_key(i);
            cache.insert(k, vec![i as f32; DIM]);
            new_keys.push(k);
        }
        assert_eq!(cache.order.len(), MAX_CACHED + 3);

        // Reading oldest key (0) and newest key before persist must succeed.
        let requested = [synth_key(0), synth_key(MAX_CACHED as u64 + 2)];
        let mut out = Vec::with_capacity(requested.len() * DIM * 4);
        for key in &requested {
            for v in &cache.map[key] {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
        assert_eq!(f32::from_le_bytes(out[0..4].try_into().unwrap()), 0.0);
        assert_eq!(
            f32::from_le_bytes(out[DIM * 4..DIM * 4 + 4].try_into().unwrap()),
            (MAX_CACHED + 2) as f32
        );

        // Persist trims oldest 3 keys from both order and map and rewrites file.
        cache.persist(&path, &new_keys).unwrap();
        assert_eq!(cache.order.len(), MAX_CACHED);
        assert_eq!(cache.map.len(), MAX_CACHED);
        assert!(!cache.map.contains_key(&synth_key(0)));
        assert!(!cache.map.contains_key(&synth_key(2)));
        assert!(cache.map.contains_key(&synth_key(3)));
        assert!(cache.map.contains_key(&synth_key(MAX_CACHED as u64 + 2)));

        let reloaded = Cache::load(&path);
        assert_eq!(reloaded.order.len(), MAX_CACHED);
        assert_eq!(reloaded.order[0], synth_key(3));
        assert_eq!(reloaded.order[MAX_CACHED - 1], synth_key(MAX_CACHED as u64 + 2));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resident_cache_reuses_same_dir_and_invalidates_on_dir_change() {
        let _lock = TEST_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir1 = make_temp_dir("dir-change-1");
        let dir2 = make_temp_dir("dir-change-2");

        let text = "title: Shared | text: Same text in two dirs".to_string();
        let key = text_key(&text);

        let mut c1 = Cache::default();
        c1.insert(key, vec![1.25; DIM]);
        c1.save(&cache_path(&dir1)).unwrap();

        let mut c2 = Cache::default();
        c2.insert(key, vec![2.5; DIM]);
        c2.save(&cache_path(&dir2)).unwrap();

        // First call loads dir1 into resident cache.
        let out1 = embed(&dir1, std::slice::from_ref(&text), &mut |_| {}).unwrap();
        assert_eq!(f32::from_le_bytes(out1[0..4].try_into().unwrap()), 1.25);

        // Delete dir1's file on disk: second call for dir1 still hits resident memory cache.
        fs::remove_file(cache_path(&dir1)).unwrap();
        let out1_cached = embed(&dir1, std::slice::from_ref(&text), &mut |_| {}).unwrap();
        assert_eq!(out1_cached, out1);

        // Switching to dir2 invalidates resident cache and loads dir2 from disk.
        let out2 = embed(&dir2, std::slice::from_ref(&text), &mut |_| {}).unwrap();
        assert_eq!(f32::from_le_bytes(out2[0..4].try_into().unwrap()), 2.5);

        remove_models(&dir1).unwrap();
        let _ = fs::remove_dir_all(&dir1);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn remove_models_clears_resident_state_and_files() {
        let _lock = TEST_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = make_temp_dir("remove-clears-state");
        fs::create_dir_all(dir.join(MODEL_DIR)).unwrap();
        fs::create_dir_all(dir.join(RUNTIME_DIR)).unwrap();

        let text = "title: Cached | text: Entry".to_string();
        let mut cache = Cache::default();
        cache.insert(text_key(&text), vec![3.0; DIM]);
        cache.save(&cache_path(&dir)).unwrap();

        // Populate resident cache.
        let _ = embed(&dir, &[text], &mut |_| {}).unwrap();
        {
            let state = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
            assert!(state.cache.is_some());
        }

        let prev_gen = {
            let state = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
            state.engine_gen
        };
        remove_models(&dir).unwrap();

        {
            let state = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
            assert!(state.cache.is_none());
            assert!(state.engine.is_none());
            assert_ne!(state.engine_gen, prev_gen);
        }
        assert!(!dir.join(MODEL_DIR).exists());
        assert!(!cache_path(&dir).exists());
        assert!(!dir.join(RUNTIME_DIR).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn idle_eviction_respects_engine_generation() {
        let mut state = EmbedderState::new();
        state.engine_gen = 7;
        // Stale generation does not clear.
        assert!(!clear_engine_if_gen(&mut state, 6));
        assert!(!clear_engine_if_gen(&mut state, 8));
        // Matching generation clears.
        assert!(clear_engine_if_gen(&mut state, 7));

        // Verify background eviction thread runs cleanly without deadlocking.
        let _lock = TEST_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let gen = {
            let mut s = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
            s.engine_gen = s.engine_gen.wrapping_add(1);
            s.engine_gen
        };
        spawn_engine_eviction(gen, Duration::from_millis(10));
        std::thread::sleep(Duration::from_millis(40));
        let s = EMBED_STATE.lock().unwrap_or_else(|e| e.into_inner());
        assert!(s.engine.is_none());
    }
}
