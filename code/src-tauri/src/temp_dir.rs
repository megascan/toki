//! Randomized, owner-only temporary directories and files.
//!
//! All runtime temp directories use cryptographically random names and atomic
//! `mkdir` (`DirBuilder::create`, failing closed on `AlreadyExists`) with mode
//! `0o700` on Unix so local users cannot pre-plant directories, hijack files
//! via symlinks, or connect to per-session IPC sockets.

use std::fs::{DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// Create a directory atomically with `0o700` permissions on Unix.
/// Fails closed if `path` already exists (including symlinks).
pub fn create_private_dir(path: &Path) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

/// Create a uniquely named `<prefix>-<hex>` directory inside `base` with
/// `random_bytes` of cryptographic entropy and `0o700` permissions on Unix.
pub fn create_private_temp_dir_in(
    base: &Path,
    prefix: &str,
    random_bytes: usize,
) -> io::Result<PathBuf> {
    let mut raw = vec![0u8; random_bytes];
    getrandom::fill(&mut raw)
        .map_err(|e| io::Error::new(io::ErrorKind::Other, format!("getrandom: {e}")))?;
    let mut hex = String::with_capacity(random_bytes * 2);
    for b in raw {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    let dir = base.join(format!("{prefix}-{hex}"));
    create_private_dir(&dir)?;
    Ok(dir)
}

/// Create a uniquely named `<prefix>-<32-hex>` directory inside
/// `std::env::temp_dir()` using 16 random bytes and `0o700` permissions on Unix.
pub fn create_private_temp_dir(prefix: &str) -> io::Result<PathBuf> {
    create_private_temp_dir_in(&std::env::temp_dir(), prefix, 16)
}

/// Atomically create a new owner-only executable file (`0o700` on Unix) and
/// write `content`. Uses `create_new(true)` (`O_CREAT | O_EXCL`) so it never
/// follows symlinks or overwrites existing files.
pub fn write_private_executable(path: &Path, content: &[u8]) -> io::Result<()> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o700);
    }
    let mut file = opts.open(path)?;
    file.write_all(content)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_random_private_temp_dirs() {
        let d1 = create_private_temp_dir("toki-test-priv").expect("create d1");
        let d2 = create_private_temp_dir("toki-test-priv").expect("create d2");
        assert_ne!(d1, d2);
        let name1 = d1.file_name().unwrap().to_string_lossy();
        assert!(name1.starts_with("toki-test-priv-"), "unexpected name: {name1}");
        // 16 random bytes = 32 hex chars
        assert_eq!(name1.len(), "toki-test-priv-".len() + 32);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&d1).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "expected 0o700, got {mode:o}");
        }

        let _ = std::fs::remove_dir_all(&d1);
        let _ = std::fs::remove_dir_all(&d2);
    }

    #[test]
    fn create_private_dir_rejects_existing_path() {
        let d = create_private_temp_dir("toki-test-exists").expect("create");
        let err = create_private_dir(&d).expect_err("must fail on existing dir");
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn write_private_executable_rejects_existing_and_symlinks() {
        let dir = create_private_temp_dir("toki-test-exec").expect("create dir");
        let script = dir.join("run.sh");
        write_private_executable(&script, b"#!/bin/sh\nexit 0\n").expect("write script");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&script).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "expected 0o700, got {mode:o}");
        }

        // Pre-existing file must be rejected.
        let err = write_private_executable(&script, b"overwrite").expect_err("must fail");
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(&script).unwrap(), "#!/bin/sh\nexit 0\n");

        // Symlink must be rejected without modifying the target.
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let canary = dir.join("canary.txt");
            std::fs::write(&canary, "untouched").unwrap();
            std::fs::set_permissions(&canary, std::fs::Permissions::from_mode(0o600)).unwrap();

            let link = dir.join("symlink-exec");
            symlink(&canary, &link).unwrap();
            let err = write_private_executable(&link, b"pwned").expect_err("must reject symlink");
            assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
            assert_eq!(std::fs::read_to_string(&canary).unwrap(), "untouched");
            assert_eq!(
                std::fs::metadata(&canary).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
