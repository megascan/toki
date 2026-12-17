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
/// One embedding run at a time (they share the cache file).
static EMBED_LOCK: Mutex<()> = Mutex::new(());
/// ONNX Runtime can only be initialised once per process.
static ORT_READY: OnceLock<()> = OnceLock::new();
#[cfg(test)]
static TEST_EMBEDDER: Mutex<()> = Mutex::new(());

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

fn status_in(dir: &Path) -> EmbedderStatus {
    let installing = INSTALLING.load(Ordering::SeqCst);
    let Ok(rt) = runtime() else {
        return EmbedderStatus { supported: false, installed: false, download_bytes: 0, installing };
    };
    let (download_bytes, _) = remaining(dir, rt);
    EmbedderStatus { supported: true, installed: download_bytes == 0, download_bytes, installing }
}

#[tauri::command]
pub fn embedder_status(app: AppHandle) -> Result<EmbedderStatus, String> {
    Ok(status_in(&models_dir(&app)?))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Stream `a` to `dest`, checking size + SHA-256 before it lands.
fn download(a: &Asset, dest: &Path, on_bytes: &mut dyn FnMut(u64)) -> Result<(), String> {
    download_asset(a.url, a.name, a.size, a.sha256, dest, on_bytes)
}

fn download_asset(
    url: &str,
    name: &str,
    size: u64,
    sha256: &str,
    dest: &Path,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<(), String> {
    let part = PathBuf::from(format!("{}.part", dest.display()));
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(60))
        .build();
    let resp = agent
        .get(url)
        .call()
        .map_err(|e| format!("Couldn't download {name}: {e}"))?;
    let mut reader = resp.into_reader();
    let mut file = fs::File::create(&part).map_err(|e| format!("Couldn't save {name}: {e}"))?;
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
            Err(e) => break Err(format!("Download of {name} was interrupted: {e}")),
        };
        if let Err(e) = file.write_all(&buf[..n]) {
            break Err(format!("Couldn't save {name}: {e}"));
        }
        hasher.update(&buf[..n]);
        written += n as u64;
        on_bytes(n as u64);
    };
    drop(file);
    let result = result.and_then(|()| {
        if written != size || hex(&hasher.finalize()) != sha256 {
            Err(format!("{name} didn't match the expected file — try again"))
        } else {
            fs::rename(&part, dest).map_err(|e| format!("Couldn't save {name}: {e}"))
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

fn remove_in(dir: &Path) -> Result<(), String> {
    CANCEL.store(true, Ordering::SeqCst);
    let _guard = EMBED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
    remove_in(&models_dir(&app)?)
}

// ─── Vector cache ───────────────────────────────────────────────────────────

const CACHE_MAGIC: &[u8; 8] = b"TOKIEMB1";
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
        let record = 16 + DIM * 4;
        if bytes.len() < 8 || &bytes[..8] != CACHE_MAGIC {
            return cache;
        }
        for chunk in bytes[8..].chunks_exact(record) {
            let mut key = [0u8; 16];
            key.copy_from_slice(&chunk[..16]);
            let vec = chunk[16..].as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
            cache.insert(key, vec);
        }
        cache
    }

    fn encode(&self) -> Vec<u8> {
        let keep = &self.order[self.order.len().saturating_sub(MAX_CACHED)..];
        let mut out = Vec::with_capacity(8 + keep.len() * (16 + DIM * 4));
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

    fn load(path: &Path) -> Self {
        fs::read(path).map(|b| Self::decode(&b)).unwrap_or_default()
    }

    fn save(&self, path: &Path) -> Result<(), String> {
        let part = PathBuf::from(format!("{}.part", path.display()));
        fs::write(&part, self.encode()).map_err(|e| e.to_string())?;
        fs::rename(&part, path).map_err(|e| e.to_string())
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
    let _guard = EMBED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = cache_path(dir);
    let mut cache = Cache::load(&path);

    let keys: Vec<Key> = texts.iter().map(|t| text_key(t)).collect();
    let mut seen = std::collections::HashSet::new();
    let misses: Vec<usize> = (0..texts.len())
        .filter(|&i| !cache.map.contains_key(&keys[i]) && seen.insert(keys[i]))
        .collect();

    if !misses.is_empty() {
        let total = misses.len() as u64;
        on_progress(Progress { done: 0, total });
        let mut engine = Engine::load(dir)?;
        let mut encoded: Vec<(usize, tokenizers::Encoding)> = misses
            .iter()
            .map(|&i| engine.tokenizer.encode(texts[i].as_str(), true).map(|e| (i, e)))
            .collect::<Result<_, _>>()
            .map_err(|e| format!("Couldn't tokenize: {e}"))?;
        // Similar lengths per batch = less padding = faster.
        encoded.sort_by_key(|(_, e)| e.get_ids().len());
        let mut done = 0u64;
        for chunk in encoded.chunks(BATCH) {
            let batch: Vec<_> = chunk.iter().map(|(_, e)| e.clone()).collect();
            for ((i, _), vec) in chunk.iter().zip(engine.run(&batch)?) {
                cache.insert(keys[*i], vec);
            }
            done += chunk.len() as u64;
            on_progress(Progress { done, total });
        }
        cache.save(&path)?;
    }

    let mut out = Vec::with_capacity(texts.len() * DIM * 4);
    for key in &keys {
        for v in &cache.map[key] {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    Ok(out)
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
            .chunks_exact(DIM * 4)
            .map(|c| c.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect())
            .collect();
        let dot = |a: &[f32], b: &[f32]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>();
        let (sg, erased, kon) = (dot(&v[3], &v[0]), dot(&v[3], &v[1]), dot(&v[3], &v[2]));
        eprintln!("time travel → Steins;Gate {sg:.3}, ERASED {erased:.3}, K-On! {kon:.3}");
        assert!((dot(&v[0], &v[0]) - 1.0).abs() < 1e-3, "vectors are normalised");
        assert!(sg > kon && erased > kon);
        // Second call is served from the cache.
        let mut misses = 0;
        assert_eq!(embed(&dir, &texts, &mut |p| misses = p.total).unwrap(), bytes);
        assert_eq!(misses, 0);
    }

    #[test]
    fn manifest_is_pinned() {
        for a in MODEL_FILES {
            assert!(a.url.contains("/resolve/daa72c5"), "{} must be pinned to a revision", a.name);
            assert_eq!(a.sha256.len(), 64);
        }
    }

    fn temp_embedder_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "toki-embedder-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn serve_once(payload: Vec<u8>) -> (String, std::thread::JoinHandle<()>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok(req) = server.recv() {
                let _ = req.respond(tiny_http::Response::from_data(payload));
            }
        });
        (format!("http://127.0.0.1:{port}/asset"), handle)
    }

    #[test]
    fn download_verifies_size_sha256_cancellation_and_cleans_part() {
        let _serial = TEST_EMBEDDER.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_embedder_dir("download");
        let data = b"hello onnx runtime payload".to_vec();
        let digest = hex(&Sha256::digest(&data));

        // 1. Valid download succeeds, reports bytes, and leaves no .part file.
        CANCEL.store(false, Ordering::SeqCst);
        let (url, handle) = serve_once(data.clone());
        let dest = dir.join("ok.bin");
        let part = PathBuf::from(format!("{}.part", dest.display()));
        let mut seen = 0u64;
        download_asset(&url, "ok.bin", data.len() as u64, &digest, &dest, &mut |n| seen += n).unwrap();
        handle.join().unwrap();
        assert_eq!(seen, data.len() as u64);
        assert_eq!(fs::read(&dest).unwrap(), data);
        assert!(!part.exists());

        // 2. Size mismatch fails and removes .part.
        CANCEL.store(false, Ordering::SeqCst);
        let (url, handle) = serve_once(data.clone());
        let bad_size_dest = dir.join("bad-size.bin");
        let bad_size_part = PathBuf::from(format!("{}.part", bad_size_dest.display()));
        let err = download_asset(&url, "bad-size.bin", data.len() as u64 + 1, &digest, &bad_size_dest, &mut |_| {})
            .unwrap_err();
        handle.join().unwrap();
        assert!(err.contains("didn't match"), "{err}");
        assert!(!bad_size_dest.exists());
        assert!(!bad_size_part.exists());

        // 3. SHA-256 mismatch (same size) fails and removes .part.
        CANCEL.store(false, Ordering::SeqCst);
        let (url, handle) = serve_once(data.clone());
        let bad_hash_dest = dir.join("bad-hash.bin");
        let bad_hash_part = PathBuf::from(format!("{}.part", bad_hash_dest.display()));
        let wrong_hash = "0".repeat(64);
        let err = download_asset(&url, "bad-hash.bin", data.len() as u64, &wrong_hash, &bad_hash_dest, &mut |_| {})
            .unwrap_err();
        handle.join().unwrap();
        assert!(err.contains("didn't match"), "{err}");
        assert!(!bad_hash_dest.exists());
        assert!(!bad_hash_part.exists());

        // 4. Cancellation aborts and removes .part.
        CANCEL.store(false, Ordering::SeqCst);
        embedder_cancel();
        let (url, handle) = serve_once(data.clone());
        let cancel_dest = dir.join("cancelled.bin");
        let cancel_part = PathBuf::from(format!("{}.part", cancel_dest.display()));
        let err = download_asset(&url, "cancelled.bin", data.len() as u64, &digest, &cancel_dest, &mut |_| {})
            .unwrap_err();
        handle.join().unwrap();
        assert_eq!(err, "Download cancelled");
        assert!(!cancel_dest.exists());
        assert!(!cancel_part.exists());
        CANCEL.store(false, Ordering::SeqCst);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_lib_unpacks_tgz_and_zip_and_reports_missing_entries() {
        let dir = temp_embedder_dir("extract");
        let lib_bytes = b"fake-onnxruntime-binary";

        // Build a .tar.gz archive.
        let tgz_path = dir.join("ort.tgz");
        {
            let f = fs::File::create(&tgz_path).unwrap();
            let enc = flate2::write::GzEncoder::new(f, flate2::Compression::default());
            let mut builder = tar::Builder::new(enc);
            let mut header = tar::Header::new_gnu();
            header.set_size(lib_bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, "ort/lib/libonnxruntime.so", &lib_bytes[..]).unwrap();
            builder.into_inner().unwrap().finish().unwrap();
        }
        let out_tgz = dir.join("libonnxruntime.so");
        extract_lib(&tgz_path, "ort/lib/libonnxruntime.so", &out_tgz).unwrap();
        assert_eq!(fs::read(&out_tgz).unwrap(), lib_bytes);

        let missing_tgz = dir.join("missing-tgz.so");
        let err = extract_lib(&tgz_path, "ort/lib/nope.so", &missing_tgz).unwrap_err();
        assert!(err.contains("missing from archive"), "{err}");
        assert!(!missing_tgz.exists());

        // Build a .zip archive.
        let zip_path = dir.join("ort.zip");
        {
            let f = fs::File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(f);
            writer
                .start_file("ort/lib/onnxruntime.dll", zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(lib_bytes).unwrap();
            writer.finish().unwrap();
        }
        let out_zip = dir.join("onnxruntime.dll");
        extract_lib(&zip_path, "ort/lib/onnxruntime.dll", &out_zip).unwrap();
        assert_eq!(fs::read(&out_zip).unwrap(), lib_bytes);

        let missing_zip = dir.join("missing-zip.dll");
        let err = extract_lib(&zip_path, "ort/lib/nope.dll", &missing_zip).unwrap_err();
        assert!(err.contains("Couldn't unpack ONNX Runtime"), "{err}");
        assert!(!missing_zip.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_remove_cancel_and_embed_cache_hit() {
        let _serial = TEST_EMBEDDER.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_embedder_dir("commands");
        CANCEL.store(false, Ordering::SeqCst);

        // Empty directory: not installed.
        let initial = status_in(&dir);
        if let Ok(rt) = runtime() {
            assert!(initial.supported);
            assert!(!initial.installed);
            assert!(initial.download_bytes > 0);

            // Populate expected model files (sparse with matching lengths) and runtime lib.
            fs::create_dir_all(dir.join(MODEL_DIR)).unwrap();
            for a in MODEL_FILES {
                let f = fs::File::create(dir.join(MODEL_DIR).join(a.name)).unwrap();
                f.set_len(a.size).unwrap();
            }
            fs::create_dir_all(dir.join(RUNTIME_DIR)).unwrap();
            fs::write(dir.join(RUNTIME_DIR).join(rt.lib), b"rt").unwrap();

            let ready = status_in(&dir);
            assert!(ready.installed);
            assert_eq!(ready.download_bytes, 0);
        }

        // Pre-seed vector cache and verify embed() returns cached vectors with 0 progress calls.
        let texts = vec!["title: Frieren | text: elf mage".to_string(), "title: K-On! | text: tea".to_string()];
        let mut cache = Cache::default();
        cache.insert(text_key(&texts[0]), vec![1.5; DIM]);
        cache.insert(text_key(&texts[1]), vec![-2.25; DIM]);
        cache.save(&cache_path(&dir)).unwrap();

        let mut progress_calls = 0usize;
        let bytes = embed(&dir, &texts, &mut |_| progress_calls += 1).unwrap();
        assert_eq!(progress_calls, 0);
        assert_eq!(bytes.len(), texts.len() * DIM * 4);
        let first_val = f32::from_le_bytes(bytes[0..4].try_into().unwrap());
        let second_val = f32::from_le_bytes(bytes[DIM * 4..DIM * 4 + 4].try_into().unwrap());
        assert_eq!(first_val, 1.5);
        assert_eq!(second_val, -2.25);

        // Cancel sets CANCEL, and remove_in deletes model, runtime, and cache file.
        embedder_cancel();
        assert!(CANCEL.load(Ordering::SeqCst));
        remove_in(&dir).unwrap();
        assert!(!dir.join(MODEL_DIR).exists());
        assert!(!dir.join(RUNTIME_DIR).exists());
        assert!(!cache_path(&dir).exists());
        CANCEL.store(false, Ordering::SeqCst);

        let _ = fs::remove_dir_all(&dir);
    }
}
