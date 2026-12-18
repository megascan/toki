use crate::host::KeyringSecretStore;

/// `Ok(None)` when nothing is stored; `Err` when the store itself is unusable.
#[tauri::command(async)]
pub fn secret_get(key: String) -> Result<Option<String>, String> {
    toki_core::secrets::secret_get(&KeyringSecretStore, &key)
}

#[tauri::command(async)]
pub fn secret_set(key: String, value: String) -> Result<(), String> {
    toki_core::secrets::secret_set(&KeyringSecretStore, &key, &value)
}

#[tauri::command(async)]
pub fn secret_delete(key: String) -> Result<(), String> {
    toki_core::secrets::secret_delete(&KeyringSecretStore, &key)
}

#[cfg(test)]
mod tests {
    use keyring::Entry;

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
