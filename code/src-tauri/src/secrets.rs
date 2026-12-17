//! OS credential store (Secret Service / Keychain / Credential Manager) for
//! secrets that must not sit in plaintext plugin-store JSON: the AniList
//! access token ((almost) full-account scope) and the Discord webhook URL
//! (anyone holding it can post to the channel).
//!
//! Keys are allowlisted so the WebView can't use this as a general keychain
//! reader. Each may be scoped to a profile (AniList user id): `key:12345`. Callers fall back to plugin-store when no credential store is
//! available (e.g. a Linux session without a Secret Service daemon).

use keyring::Entry;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

const SERVICE: &str = "com.toki.app";
const ALLOWED_KEYS: &[&str] = &["anilist_access_token", "discord_webhook_url"];
const KEYRING_TIMEOUT: Duration = Duration::from_secs(2);

fn allowed(key: &str) -> bool {
    let (base, profile) = match key.split_once(':') {
        Some((base, id)) => (base, Some(id)),
        None => (key, None),
    };
    ALLOWED_KEYS.contains(&base)
        && profile.is_none_or(|id| {
            // Local (no-account) profiles have negative ids (lib/profiles.ts).
            let digits = id.strip_prefix('-').unwrap_or(id);
            !digits.is_empty() && digits.len() <= 12 && digits.bytes().all(|b| b.is_ascii_digit())
        })
}

fn validate_key(key: &str) -> Result<(), String> {
    if !allowed(key) {
        return Err(format!("secret key not allowed: {key}"));
    }
    Ok(())
}

fn entry(key: &str) -> Result<Entry, String> {
    validate_key(key)?;
    Entry::new(SERVICE, key).map_err(|e| format!("credential store: {e}"))
}

fn run_with_timeout<T, F>(timeout: Duration, op: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("toki-keyring".into())
        .spawn(move || {
            let _ = tx.send(op());
        })
        .map_err(|e| format!("credential store thread: {e}"))?;
    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            Err(format!("credential store timed out after {}s", timeout.as_secs()))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("credential store worker exited unexpectedly".into())
        }
    }
}

/// `Ok(None)` when nothing is stored; `Err` when the store itself is unusable or times out.
#[tauri::command(async)]
pub fn secret_get(key: String) -> Result<Option<String>, String> {
    validate_key(&key)?;
    run_with_timeout(KEYRING_TIMEOUT, move || match entry(&key)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("credential store: {e}")),
    })
}

#[tauri::command(async)]
pub fn secret_set(key: String, value: String) -> Result<(), String> {
    validate_key(&key)?;
    run_with_timeout(KEYRING_TIMEOUT, move || {
        entry(&key)?
            .set_password(&value)
            .map_err(|e| format!("credential store: {e}"))
    })
}

#[tauri::command(async)]
pub fn secret_delete(key: String) -> Result<(), String> {
    validate_key(&key)?;
    run_with_timeout(KEYRING_TIMEOUT, move || match entry(&key)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("credential store: {e}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn rejects_unlisted_keys() {
        assert!(secret_get("ssh_private_key".into()).is_err());
        assert!(secret_set("anything".into(), "x".into()).is_err());
        assert!(secret_delete("anything".into()).is_err());
    }

    #[test]
    fn profile_scoped_keys() {
        assert!(allowed("anilist_access_token"));
        assert!(allowed("anilist_access_token:12345"));
        assert!(allowed("discord_webhook_url:7"));
        assert!(allowed("discord_webhook_url:-123456"));
        assert!(!allowed("discord_webhook_url:-"));
        assert!(!allowed("discord_webhook_url:--1"));
        assert!(!allowed("anilist_access_token:"));
        assert!(!allowed("anilist_access_token:abc"));
        assert!(!allowed("anilist_access_token:1:2"));
        assert!(!allowed("anilist_access_token:1234567890123"));
        assert!(!allowed("ssh_private_key:1"));
    }

    #[test]
    fn times_out_stalled_keyring_operation() {
        let start = Instant::now();
        let err = run_with_timeout::<Option<String>, _>(KEYRING_TIMEOUT, || {
            thread::sleep(Duration::from_secs(10));
            Ok(Some("late".into()))
        })
        .expect_err("10s stall must time out");
        let elapsed = start.elapsed();
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(
            elapsed >= Duration::from_millis(1800) && elapsed < Duration::from_secs(3),
            "expected ~2s timeout, took {elapsed:?}"
        );
    }

    #[test]
    fn returns_fast_keyring_result() {
        let val = run_with_timeout(KEYRING_TIMEOUT, || Ok(Some("tok".to_string()))).unwrap();
        assert_eq!(val.as_deref(), Some("tok"));
    }

    #[test]
    fn reports_panicking_worker() {
        let err = run_with_timeout::<(), _>(KEYRING_TIMEOUT, || panic!("boom"))
            .expect_err("panicking worker should return Err");
        assert!(err.contains("exited unexpectedly"), "unexpected error: {err}");
    }

    /// Hits the real OS store: `cargo test -- --ignored keyring_round_trip`.
    #[test]
    #[ignore]
    fn keyring_round_trip() {
        let e = Entry::new("com.toki.app.test", "round_trip").unwrap();
        e.set_password("s3cret").expect("set");
        assert_eq!(e.get_password().expect("get"), "s3cret");
        e.delete_credential().expect("delete");
        assert!(matches!(e.get_password(), Err(keyring::Error::NoEntry)));
    }
}
