//! On-device taste model for discovery: EmbeddingGemma 2 (text-only, q8 ONNX)
//! run through ONNX Runtime. Nothing heavy is bundled — setup downloads pinned,
//! hash-checked files into app data and the runtime is loaded dynamically.
//! Vectors are cached on disk by text hash, so each show is embedded once.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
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

#[derive(Clone)]
pub struct Asset {
    pub url: Cow<'static, str>,
    pub name: Cow<'static, str>,
    pub size: u64,
    pub sha256: Cow<'static, str>,
}

/// Pinned revision of onnx-community/embeddinggemma-2-ONNX (Apache 2.0).
const MODEL_DIR: &str = "embeddinggemma-2-q8-daa72c5";
const MODEL_FILES: &[Asset] = &[
    Asset {
        url: Cow::Borrowed("https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/onnx/model_quantized.onnx"),
        name: Cow::Borrowed("model_quantized.onnx"),
        size: 495_165,
        sha256: Cow::Borrowed("d06edd601f851c633a2519304cbeb8dc6170d7ceb61b436625c17fb9b6e74953"),
    },
    Asset {
        url: Cow::Borrowed("https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/onnx/model_quantized.onnx_data"),
        name: Cow::Borrowed("model_quantized.onnx_data"),
        size: 313_724_928,
        sha256: Cow::Borrowed("278a7ff1248c3618e4bd11a607fc54f7bdc7778854230f3956d3f86bd9db4f3b"),
    },
    Asset {
        url: Cow::Borrowed("https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/tokenizer.json"),
        name: Cow::Borrowed("tokenizer.json"),
        size: 32_170_510,
        sha256: Cow::Borrowed("4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4"),
    },
];

/// Microsoft's official ONNX Runtime release for this platform; `entry` is the
/// library inside the archive, saved as `lib`.
#[derive(Clone)]
pub struct Runtime {
    pub archive: Asset,
    pub entry: Cow<'static, str>,
    pub lib: Cow<'static, str>,
}

const RUNTIME_DIR: &str = "onnxruntime-1.28.3";

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
static RUNTIME: Option<Runtime> = Some(Runtime {
    archive: Asset {
        url: Cow::Borrowed("https://github.com/microsoft/onnxruntime/releases/download/v1.28.3/onnxruntime-linux-x64-1.28.3.tgz"),
        name: Cow::Borrowed("onnxruntime-linux-x64-1.28.3.tgz"),
        size: 9_130_098,
        sha256: Cow::Borrowed("db14e4863bd37893fc59729d986ab2a0d043d10b7d44da1913c4982b7e3d009c"),
    },
    entry: Cow::Borrowed("onnxruntime-linux-x64-1.28.3/lib/libonnxruntime.so.1.28.3"),
    lib: Cow::Borrowed("libonnxruntime.so"),
});

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
static RUNTIME: Option<Runtime> = Some(Runtime {
    archive: Asset {
        url: Cow::Borrowed("https://github.com/microsoft/onnxruntime/releases/download/v1.28.3/onnxruntime-linux-aarch64-1.28.3.tgz"),
        name: Cow::Borrowed("onnxruntime-linux-aarch64-1.28.3.tgz"),
        size: 8_123_797,
        sha256: Cow::Borrowed("6c6b1ae96d7b0be9f555092857c6a4f2b0b5587a5298d732d9e52e8253038ce7"),
    },
    entry: Cow::Borrowed("onnxruntime-linux-aarch64-1.28.3/lib/libonnxruntime.so.1.28.3"),
    lib: Cow::Borrowed("libonnxruntime.so"),
});

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
static RUNTIME: Option<Runtime> = Some(Runtime {
    archive: Asset {
        url: Cow::Borrowed("https://github.com/microsoft/onnxruntime/releases/download/v1.28.3/onnxruntime-osx-arm64-1.28.3.tgz"),
        name: Cow::Borrowed("onnxruntime-osx-arm64-1.28.3.tgz"),
        size: 33_057_743,
        sha256: Cow::Borrowed("c436bd9f47dbce6f6311ccc21de97f829b3c862c09d24aa321958cb72f0a1d32"),
    },
    entry: Cow::Borrowed("onnxruntime-osx-arm64-1.28.3/lib/libonnxruntime.1.28.3.dylib"),
    lib: Cow::Borrowed("libonnxruntime.dylib"),
});

#[cfg(all(windows, target_arch = "x86_64"))]
static RUNTIME: Option<Runtime> = Some(Runtime {
    archive: Asset {
        url: Cow::Borrowed("https://github.com/microsoft/onnxruntime/releases/download/v1.28.3/onnxruntime-win-x64-1.28.3.zip"),
        name: Cow::Borrowed("onnxruntime-win-x64-1.28.3.zip"),
        size: 78_606_946,
        sha256: Cow::Borrowed("1d6fab48e85f948436af7c8c971d2c145cf224e2c444755dec894f8b0de11a83"),
    },
    entry: Cow::Borrowed("onnxruntime-win-x64-1.28.3/lib/onnxruntime.dll"),
    lib: Cow::Borrowed("onnxruntime.dll"),
});

#[cfg(not(any(
    all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")),
    all(target_os = "macos", target_arch = "aarch64"),
    all(windows, target_arch = "x86_64"),
)))]
static RUNTIME: Option<Runtime> = None;

/// ONNX Runtime can only be initialised once per process.
static ORT_READY: OnceLock<()> = OnceLock::new();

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

pub trait InferenceRunner {
    fn embed_misses(
        &self,
        dir: &Path,
        texts: &[&str],
        on_batch: &mut dyn FnMut(&[usize], Vec<Vec<f32>>),
    ) -> Result<(), String>;
}

struct OrtRunner<'a> {
    model_dir: &'a str,
    runtime_dir: &'a str,
    runtime: Option<&'a Runtime>,
}

impl InferenceRunner for OrtRunner<'_> {
    fn embed_misses(
        &self,
        dir: &Path,
        texts: &[&str],
        on_batch: &mut dyn FnMut(&[usize], Vec<Vec<f32>>),
    ) -> Result<(), String> {
        let rt = self
            .runtime
            .ok_or_else(|| "The taste model isn't available on this platform".to_string())?;
        let mut engine = Engine::load(dir, self.model_dir, self.runtime_dir, rt)?;
        let mut encoded: Vec<(usize, tokenizers::Encoding)> = texts
            .iter()
            .enumerate()
            .map(|(i, t)| engine.tokenizer.encode(*t, true).map(|e| (i, e)))
            .collect::<Result<_, _>>()
            .map_err(|e| format!("Couldn't tokenize: {e}"))?;
        // Similar lengths per batch = less padding = faster.
        encoded.sort_by_key(|(_, e)| e.get_ids().len());
        for chunk in encoded.chunks(BATCH) {
            let indices: Vec<usize> = chunk.iter().map(|(i, _)| *i).collect();
            let batch: Vec<_> = chunk.iter().map(|(_, e)| e.clone()).collect();
            let vecs = engine.run(&batch)?;
            on_batch(&indices, vecs);
        }
        Ok(())
    }
}

pub struct EmbedderService {
    installing: AtomicBool,
    cancel: AtomicBool,
    /// One embedding run at a time (they share the cache file).
    embed_lock: Mutex<()>,
    agent: ureq::Agent,
    model_dir: Cow<'static, str>,
    runtime_dir: Cow<'static, str>,
    model_files: Vec<Asset>,
    runtime: Option<Runtime>,
}

impl Default for EmbedderService {
    fn default() -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(20))
            .timeout_read(Duration::from_secs(60))
            .build();
        Self::new(
            agent,
            Cow::Borrowed(MODEL_DIR),
            Cow::Borrowed(RUNTIME_DIR),
            MODEL_FILES.to_vec(),
            RUNTIME.clone(),
        )
    }
}

impl EmbedderService {
    pub fn new(
        agent: ureq::Agent,
        model_dir: Cow<'static, str>,
        runtime_dir: Cow<'static, str>,
        model_files: Vec<Asset>,
        runtime: Option<Runtime>,
    ) -> Self {
        Self {
            installing: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
            embed_lock: Mutex::new(()),
            agent,
            model_dir,
            runtime_dir,
            model_files,
            runtime,
        }
    }

    fn runtime(&self) -> Result<&Runtime, String> {
        self.runtime
            .as_ref()
            .ok_or_else(|| "The taste model isn't available on this platform".to_string())
    }

    /// Final files are only renamed into place after their hash checks out, so a
    /// file of the right size is a finished one.
    fn model_file_ready(&self, dir: &Path, a: &Asset) -> bool {
        fs::metadata(dir.join(self.model_dir.as_ref()).join(a.name.as_ref())).is_ok_and(|m| m.len() == a.size)
    }

    fn runtime_ready(&self, dir: &Path, rt: &Runtime) -> bool {
        dir.join(self.runtime_dir.as_ref()).join(rt.lib.as_ref()).is_file()
    }

    fn remaining<'a>(&'a self, dir: &Path, rt: &Runtime) -> (u64, Vec<&'a Asset>) {
        let mut bytes = 0;
        let mut todo = Vec::new();
        for a in &self.model_files {
            if !self.model_file_ready(dir, a) {
                bytes += a.size;
                todo.push(a);
            }
        }
        if !self.runtime_ready(dir, rt) {
            bytes += rt.archive.size;
        }
        (bytes, todo)
    }

    fn cache_path(&self, dir: &Path) -> PathBuf {
        dir.join(format!("{}.vectors", self.model_dir))
    }

    pub fn status(&self, dir: &Path) -> EmbedderStatus {
        let installing = self.installing.load(Ordering::SeqCst);
        let Ok(rt) = self.runtime() else {
            return EmbedderStatus {
                supported: false,
                installed: false,
                download_bytes: 0,
                installing,
            };
        };
        let (download_bytes, _) = self.remaining(dir, rt);
        EmbedderStatus {
            supported: true,
            installed: download_bytes == 0,
            download_bytes,
            installing,
        }
    }

    /// Stream `a` to `dest`, checking size + SHA-256 before it lands.
    pub fn download(&self, a: &Asset, dest: &Path, on_bytes: &mut dyn FnMut(u64)) -> Result<(), String> {
        let part = PathBuf::from(format!("{}.part", dest.display()));
        let resp = self
            .agent
            .get(a.url.as_ref())
            .call()
            .map_err(|e| format!("Couldn't download {}: {e}", a.name))?;
        let mut reader = resp.into_reader();
        let mut file = fs::File::create(&part).map_err(|e| format!("Couldn't save {}: {e}", a.name))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 256 * 1024];
        let mut written = 0u64;
        let result = loop {
            if self.cancel.load(Ordering::SeqCst) {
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
            if written != a.size || hex(&hasher.finalize()) != a.sha256.as_ref() {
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

    pub fn install(&self, dir: &Path, on_progress: &mut dyn FnMut(Progress)) -> Result<(), String> {
        let rt = self.runtime()?;
        fs::create_dir_all(dir.join(self.model_dir.as_ref())).map_err(|e| e.to_string())?;
        fs::create_dir_all(dir.join(self.runtime_dir.as_ref())).map_err(|e| e.to_string())?;
        let (total, todo) = self.remaining(dir, rt);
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

        if !self.runtime_ready(dir, rt) {
            let archive = dir.join(rt.archive.name.as_ref());
            self.download(&rt.archive, &archive, &mut on_bytes)?;
            let result = extract_lib(
                &archive,
                rt.entry.as_ref(),
                &dir.join(self.runtime_dir.as_ref()).join(rt.lib.as_ref()),
            );
            let _ = fs::remove_file(&archive);
            result?;
        }
        for a in todo {
            self.download(a, &dir.join(self.model_dir.as_ref()).join(a.name.as_ref()), &mut on_bytes)?;
        }
        Ok(())
    }

    pub fn install_guarded(&self, dir: &Path, on_progress: &mut dyn FnMut(Progress)) -> Result<(), String> {
        if self.installing.swap(true, Ordering::SeqCst) {
            return Err("Already downloading".into());
        }
        self.cancel.store(false, Ordering::SeqCst);
        let result = self.install(dir, on_progress);
        self.installing.store(false, Ordering::SeqCst);
        result
    }

    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
    }

    pub fn remove(&self, dir: &Path) -> Result<(), String> {
        self.cancel.store(true, Ordering::SeqCst);
        let _guard = self.embed_lock.lock().unwrap_or_else(|e| e.into_inner());
        let model_path = dir.join(self.model_dir.as_ref());
        if model_path.exists() {
            fs::remove_dir_all(model_path).map_err(|e| format!("Couldn't remove the model: {e}"))?;
        }
        let _ = fs::remove_file(self.cache_path(dir));
        // Windows can't delete a DLL that's loaded; it's tiny, leave it until next launch.
        let _ = fs::remove_dir_all(dir.join(self.runtime_dir.as_ref()));
        Ok(())
    }

    pub fn embed(&self, dir: &Path, texts: &[String], on_progress: &mut dyn FnMut(Progress)) -> Result<Vec<u8>, String> {
        let runner = OrtRunner {
            model_dir: self.model_dir.as_ref(),
            runtime_dir: self.runtime_dir.as_ref(),
            runtime: self.runtime.as_ref(),
        };
        self.embed_with_runner(dir, texts, &runner, on_progress)
    }

    pub fn embed_with_runner(
        &self,
        dir: &Path,
        texts: &[String],
        runner: &dyn InferenceRunner,
        on_progress: &mut dyn FnMut(Progress),
    ) -> Result<Vec<u8>, String> {
        let _guard = self.embed_lock.lock().unwrap_or_else(|e| e.into_inner());
        let path = self.cache_path(dir);
        let mut cache = Cache::load(&path);

        let keys: Vec<Key> = texts.iter().map(|t| text_key(t)).collect();
        let mut seen = std::collections::HashSet::new();
        let misses: Vec<usize> = (0..texts.len())
            .filter(|&i| !cache.map.contains_key(&keys[i]) && seen.insert(keys[i]))
            .collect();

        if !misses.is_empty() {
            let total = misses.len() as u64;
            on_progress(Progress { done: 0, total });
            let miss_texts: Vec<&str> = misses.iter().map(|&i| texts[i].as_str()).collect();
            let mut done = 0u64;
            runner.embed_misses(dir, &miss_texts, &mut |indices, vecs| {
                for (&local_idx, vec) in indices.iter().zip(vecs) {
                    cache.insert(keys[misses[local_idx]], vec);
                }
                done += indices.len() as u64;
                on_progress(Progress { done, total });
            })?;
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
}

fn default_embedder() -> &'static EmbedderService {
    static EMBEDDER: OnceLock<EmbedderService> = OnceLock::new();
    EMBEDDER.get_or_init(EmbedderService::default)
}

fn models_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("models"))
        .map_err(|e| format!("No app data folder: {e}"))
}

#[tauri::command]
pub fn embedder_status(app: AppHandle) -> Result<EmbedderStatus, String> {
    let dir = models_dir(&app)?;
    Ok(default_embedder().status(&dir))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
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

/// Download whatever is missing, reporting bytes on `on_progress`.
#[tauri::command(async)]
pub fn embedder_install(app: AppHandle, on_progress: Channel<Progress>) -> Result<(), String> {
    let dir = models_dir(&app)?;
    default_embedder().install_guarded(&dir, &mut |p| {
        let _ = on_progress.send(p);
    })
}

#[tauri::command]
pub fn embedder_cancel() {
    default_embedder().cancel();
}

/// Delete the model, runtime and cached vectors (Settings → Discovery).
#[tauri::command(async)]
pub fn embedder_remove(app: AppHandle) -> Result<(), String> {
    let dir = models_dir(&app)?;
    default_embedder().remove(&dir)
}

// ─── Vector cache ───────────────────────────────────────────────────────────

const CACHE_MAGIC: &[u8; 8] = b"TOKIEMB1";
type Key = [u8; 16];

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
    fn load(dir: &Path, model_dir: &str, runtime_dir: &str, rt: &Runtime) -> Result<Self, String> {
        if ORT_READY.get().is_none() {
            let lib = dir.join(runtime_dir).join(rt.lib.as_ref());
            let _ = ort::init_from(&lib)
                .map_err(|e| format!("Couldn't load ONNX Runtime: {e}"))?
                .commit();
            let _ = ORT_READY.set(());
        }
        let model = dir.join(model_dir);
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
    let bytes = default_embedder().embed(&dir, &texts, &mut |p| {
        let _ = on_progress.send(p);
    })?;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;
    use tiny_http::{Response as HttpResponse, Server, StatusCode};

    struct MockRunner;

    impl InferenceRunner for MockRunner {
        fn embed_misses(
            &self,
            _dir: &Path,
            texts: &[&str],
            on_batch: &mut dyn FnMut(&[usize], Vec<Vec<f32>>),
        ) -> Result<(), String> {
            let indices: Vec<usize> = (0..texts.len()).collect();
            let vecs = texts
                .iter()
                .map(|t| {
                    let mut v = vec![0.0f32; DIM];
                    let lower = t.to_ascii_lowercase();
                    if lower.contains("time") || lower.contains("past") {
                        v[0] = 0.9;
                        v[1] = 0.1;
                    } else {
                        v[0] = 0.1;
                        v[1] = 0.9;
                    }
                    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
                    for x in &mut v {
                        *x /= norm;
                    }
                    v
                })
                .collect();
            on_batch(&indices, vecs);
            Ok(())
        }
    }

    fn build_tgz(entry_path: &str, data: &[u8]) -> Vec<u8> {
        let enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut tar = tar::Builder::new(enc);
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, entry_path, data).unwrap();
        let enc = tar.into_inner().unwrap();
        enc.finish().unwrap()
    }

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

    #[test]
    fn installs_and_embeds() {
        let model_bytes = b"fake-onnx-model-bytes".to_vec();
        let tok_bytes = b"{\"fake\":\"tokenizer\"}".to_vec();
        let rt_lib_bytes = b"fake-onnxruntime-shared-lib".to_vec();
        let rt_entry = "onnxruntime-test/lib/libonnxruntime.so.test";
        let rt_archive = build_tgz(rt_entry, &rt_lib_bytes);

        let server = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let port = server.server_addr().to_ip().unwrap().port();
        let srv = Arc::clone(&server);
        let m_t = model_bytes.clone();
        let t_t = tok_bytes.clone();
        let a_t = rt_archive.clone();
        let handle = thread::spawn(move || {
            for req in srv.incoming_requests() {
                match req.url() {
                    "/model.onnx" => {
                        let _ = req.respond(HttpResponse::from_data(m_t.clone()));
                    }
                    "/tokenizer.json" => {
                        let _ = req.respond(HttpResponse::from_data(t_t.clone()));
                    }
                    "/runtime.tgz" => {
                        let _ = req.respond(HttpResponse::from_data(a_t.clone()));
                    }
                    "/corrupt.bin" => {
                        let _ = req.respond(HttpResponse::from_data(b"wrong-bytes".to_vec()));
                    }
                    _ => {
                        let _ = req.respond(HttpResponse::from_string("not found").with_status_code(StatusCode(404)));
                    }
                }
            }
        });

        let sha = |b: &[u8]| hex(&Sha256::digest(b));
        let base = format!("http://127.0.0.1:{port}");
        let service = EmbedderService::new(
            ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build(),
            Cow::Borrowed("test-model"),
            Cow::Borrowed("test-runtime"),
            vec![
                Asset {
                    url: Cow::Owned(format!("{base}/model.onnx")),
                    name: Cow::Borrowed("model_quantized.onnx"),
                    size: model_bytes.len() as u64,
                    sha256: Cow::Owned(sha(&model_bytes)),
                },
                Asset {
                    url: Cow::Owned(format!("{base}/tokenizer.json")),
                    name: Cow::Borrowed("tokenizer.json"),
                    size: tok_bytes.len() as u64,
                    sha256: Cow::Owned(sha(&tok_bytes)),
                },
            ],
            Some(Runtime {
                archive: Asset {
                    url: Cow::Owned(format!("{base}/runtime.tgz")),
                    name: Cow::Borrowed("runtime.tgz"),
                    size: rt_archive.len() as u64,
                    sha256: Cow::Owned(sha(&rt_archive)),
                },
                entry: Cow::Borrowed(rt_entry),
                lib: Cow::Borrowed("libonnxruntime.so"),
            }),
        );

        let mut tag = [0u8; 6];
        getrandom::fill(&mut tag).unwrap();
        let dir = std::env::temp_dir().join(format!("toki-embedder-test-{}-{}", std::process::id(), hex(&tag)));
        fs::create_dir_all(&dir).unwrap();

        assert!(!service.status(&dir).installed);
        let mut updates = Vec::new();
        service.install(&dir, &mut |p| updates.push((p.done, p.total))).unwrap();
        assert!(service.status(&dir).installed);
        assert_eq!(service.status(&dir).download_bytes, 0);
        assert!(!updates.is_empty());
        assert_eq!(fs::read(dir.join("test-runtime").join("libonnxruntime.so")).unwrap(), rt_lib_bytes);

        // SHA-256 mismatch is rejected and cleans up .part file.
        let bad = Asset {
            url: Cow::Owned(format!("{base}/corrupt.bin")),
            name: Cow::Borrowed("corrupt.bin"),
            size: 11,
            sha256: Cow::Borrowed("0000000000000000000000000000000000000000000000000000000000000000"),
        };
        let bad_dest = dir.join("corrupt.bin");
        assert!(service.download(&bad, &bad_dest, &mut |_| {}).is_err());
        assert!(!bad_dest.exists());
        assert!(!PathBuf::from(format!("{}.part", bad_dest.display())).exists());

        let texts: Vec<String> = [
            "title: Steins;Gate | text: A self-proclaimed mad scientist discovers a way to send messages to the past.",
            "title: ERASED | text: A man is sent back in time to his childhood to prevent a string of kidnappings.",
            "title: K-On! | text: Four high school girls join the light music club and drink a lot of tea.",
            "task: search result | query: time travel",
        ]
        .map(String::from)
        .to_vec();
        let bytes = service.embed_with_runner(&dir, &texts, &MockRunner, &mut |_| {}).unwrap();
        let v: Vec<Vec<f32>> = bytes
            .chunks_exact(DIM * 4)
            .map(|c| c.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect())
            .collect();
        let dot = |a: &[f32], b: &[f32]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>();
        let (sg, erased, kon) = (dot(&v[3], &v[0]), dot(&v[3], &v[1]), dot(&v[3], &v[2]));
        assert!((dot(&v[0], &v[0]) - 1.0).abs() < 1e-3, "vectors are normalised");
        assert!(sg > kon && erased > kon);
        // Second call is served from the cache.
        let mut misses = 0;
        assert_eq!(
            service
                .embed_with_runner(&dir, &texts, &MockRunner, &mut |p| misses = p.total)
                .unwrap(),
            bytes
        );
        assert_eq!(misses, 0);

        service.remove(&dir).unwrap();
        assert!(!service.status(&dir).installed);

        server.unblock();
        let _ = handle.join();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn manifest_is_pinned() {
        for a in MODEL_FILES {
            assert!(a.url.contains("/resolve/daa72c5"), "{} must be pinned to a revision", a.name);
            assert_eq!(a.sha256.len(), 64);
        }
    }
}
