//! Secret storage implementation.
//!
//! A layered design: the OS keyring is the primary store, and a local
//! `SQLite` table holds the canonical key list (since keyring APIs don't
//! support listing entries by service). Legacy fallback rows contain raw
//! bytes. A denied macOS Keychain request must never create such a row.

use std::{collections::HashMap, path::PathBuf};

use parking_lot::Mutex;
use rusqlite::OptionalExtension;
use rusqlite::{params, Connection};
use zeroize::Zeroizing;

const SERVICE_NAME: &str = "sidex";
const SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS secret_index (
    key         TEXT PRIMARY KEY,
    fallback    BLOB,
    updated_at  INTEGER NOT NULL
);
";

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("keyring error: {0}")]
    Keyring(#[from] keyring::Error),

    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("macOS Keychain authorization required")]
    Locked,

    #[error("keyring busy")]
    Busy,

    #[error("value missing")]
    Missing,
}

struct Access {
    revision: i64,
    // None means locked for indexed secrets, or a confirmed missing backup item.
    value: Option<Zeroizing<String>>,
}

#[path = "keychain.rs"]
mod keychain;
pub use keychain::{
    claude_keychain_login, claude_keychain_present, forget_claude_login, with_silent_reads,
    BackupKeyring,
};
use keychain::{read_keychain, with_keyring};

pub struct SecretStorage {
    access: Mutex<HashMap<String, Access>>,
    db: Mutex<Connection>,
    /// When false, the OS keyring is bypassed entirely and every value lives
    /// in the `SQLite` fallback. Tests need this: a test binary is unsigned and
    /// gets a fresh code signature on each build, so keyring access blocks on
    /// a permission prompt (and on headless CI there is no keyring at all).
    use_keyring: bool,
}

impl SecretStorage {
    /// Opens the storage, creating the `SQLite` index file beneath
    /// `<app-data>/UserData`.
    pub fn open(db_path: PathBuf) -> Result<Self, StorageError> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        Self::open_with_keyring(db_path, true)
    }

    /// Opens storage backed only by the `SQLite` file, never the OS keyring.
    ///
    /// Intended for tests and for environments without a keyring daemon.
    pub fn open_without_keyring(db_path: PathBuf) -> Result<Self, StorageError> {
        Self::open_with_keyring(db_path, false)
    }

    fn open_with_keyring(db_path: PathBuf, use_keyring: bool) -> Result<Self, StorageError> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path)?;
        conn.execute_batch(SCHEMA)?;
        Ok(Self {
            access: Mutex::new(HashMap::new()),
            db: Mutex::new(conn),
            use_keyring,
        })
    }

    pub fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        self.read(key, true)
    }

    /// Background model discovery and server initialization cannot ask for access.
    pub fn get_silent(&self, key: &str) -> Result<Option<String>, StorageError> {
        self.read(key, false)
    }

    pub fn needs_unlock(&self, key: &str) -> bool {
        self.access
            .lock()
            .get(key)
            .is_some_and(|a| a.value.is_none())
    }

    /// Build one startup request from the local index. Exclude
    /// plaintext settings and disabled providers.
    pub fn preload(&self, keys: &[&str]) -> Result<(), StorageError> {
        self.preload_with(keys, |slots| keychain::read_batch(SERVICE_NAME, slots))
    }

    fn preload_with(
        &self,
        keys: &[&str],
        load: impl FnOnce(&[&str]) -> Vec<Result<String, StorageError>>,
    ) -> Result<(), StorageError> {
        if !self.use_keyring {
            return Ok(());
        }
        // Startup already owns the silent Keychain scope. Never wait on a
        // concurrent interactive read holding the cache in the opposite order.
        let mut access = self.access.try_lock().ok_or(StorageError::Busy)?;
        let mut revisions = {
            let db = self.db.lock();
            let mut stmt =
                db.prepare("SELECT key, updated_at FROM secret_index WHERE fallback IS NULL")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?;
            rows.collect::<Result<HashMap<_, _>, _>>()?
        };
        let mut pending = Vec::new();
        let mut versions = Vec::new();
        for &key in keys {
            let Some(revision) = revisions.remove(key) else {
                continue;
            };
            if access.get(key).is_some_and(|a| a.revision == revision) {
                continue;
            }
            pending.push(key);
            versions.push(revision);
        }
        if !pending.is_empty() {
            let results = load(&pending);
            for ((key, revision), result) in pending.into_iter().zip(versions).zip(results) {
                // An indexed provider key can appear absent while the login
                // keychain is unavailable. Keep it eligible for silent retry
                // and explicit unlock instead of falling back to a CLI login.
                let value = result
                    .ok()
                    .map(Zeroizing::new)
                    .filter(|v| !v.trim().is_empty());
                access.insert(key.to_owned(), Access { revision, value });
            }
        }
        Ok(())
    }

    /// Recheck an earlier denial without showing UI. Only the caller that
    /// actually recovered a key needs to reload the local model server.
    pub fn retry_locked_silent(&self, key: &str) -> bool {
        #[cfg(target_os = "macos")]
        return self.retry_locked_with(key, |allow| read_keychain(&keyring_entry(key)?, allow));

        #[cfg(not(target_os = "macos"))]
        {
            let _ = key;
            false
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn retry_locked_with(
        &self,
        key: &str,
        load: impl FnOnce(bool) -> Result<String, StorageError>,
    ) -> bool {
        let mut access = self.access.lock();
        let Some(entry) = access.get_mut(key).filter(|entry| entry.value.is_none()) else {
            return false;
        };
        // Another window may have replaced or removed the indexed item.
        let current = self
            .db
            .lock()
            .query_row(
                "SELECT updated_at FROM secret_index WHERE key = ?1 AND fallback IS NULL",
                [key],
                |row| row.get::<_, i64>(0),
            )
            .optional();
        match current {
            Ok(Some(revision)) if revision == entry.revision => {}
            Ok(_) => {
                access.remove(key);
                return false;
            }
            Err(_) => return false,
        }
        // Keep the lock marker on every failure, including transient errors.
        // Otherwise credential resolution could fall through to a CLI account.
        let Ok(value) = load(false) else {
            return false;
        };
        if value.trim().is_empty() {
            return false;
        }
        entry.value = Some(Zeroizing::new(value));
        true
    }

    fn read(&self, key: &str, interactive: bool) -> Result<Option<String>, StorageError> {
        if !self.use_keyring {
            return self.get_plain(key);
        }
        self.read_with(key, interactive, |allow| {
            read_keychain(&keyring_entry(key)?, allow)
        })
    }

    fn read_with(
        &self,
        key: &str,
        interactive: bool,
        load: impl FnOnce(bool) -> Result<String, StorageError>,
    ) -> Result<Option<String>, StorageError> {
        // Serialize concurrent reads, but never hold a database lock during OS UI.
        let mut access = self.access.lock();
        let row = self
            .db
            .lock()
            .query_row(
                "SELECT updated_at, fallback FROM secret_index WHERE key = ?1",
                [key],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?)),
            )
            .optional()?;
        let Some((revision, fallback)) = row else {
            access.remove(key);
            return Ok(None);
        };
        if let Some(bytes) = fallback {
            access.remove(key);
            return Ok(String::from_utf8(bytes).ok());
        }
        let cached = access.get(key).filter(|entry| entry.revision == revision);
        if let Some(entry) = cached {
            if let Some(value) = &entry.value {
                return Ok(Some(value.to_string()));
            }
            if !interactive {
                return Err(StorageError::Locked);
            }
        }
        // Silent provider reads can also happen on demand if preload was
        // skipped. Keep the marker through failed interactive retries, but
        // preserve normal missing-entry semantics for other secrets.
        let retryable = !interactive || cached.is_some();
        access.remove(key);
        match load(interactive) {
            Ok(value) if !retryable || !value.trim().is_empty() => {
                access.insert(
                    key.into(),
                    Access {
                        revision,
                        value: Some(Zeroizing::new(value.clone())),
                    },
                );
                Ok(Some(value))
            }
            Err(StorageError::Keyring(keyring::Error::NoEntry)) if !retryable => Ok(None),
            Err(err) if !retryable => Err(err),
            _ => {
                access.insert(
                    key.into(),
                    Access {
                        revision,
                        value: None,
                    },
                );
                Err(StorageError::Locked)
            }
        }
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        self.write_secret(key, value, false)
    }

    fn write_secret(
        &self,
        key: &str,
        value: &str,
        require_keyring: bool,
    ) -> Result<(), StorageError> {
        let mut access = self.access.lock();
        let fallback = if self.use_keyring {
            match with_keyring(|| keyring_entry(key)?.set_password(value)) {
                Ok(()) => None,
                Err(err) if require_keyring || cfg!(target_os = "macos") => return Err(err.into()),
                Err(_) => Some(value.as_bytes()),
            }
        } else {
            Some(value.as_bytes())
        };
        access.remove(key);
        let revision = self.db.lock().query_row(
            "INSERT INTO secret_index(key, fallback, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET fallback=excluded.fallback,
             updated_at=MAX(secret_index.updated_at+1, excluded.updated_at) RETURNING updated_at",
            params![key, fallback, now_millis()],
            |row| row.get(0),
        )?;
        if fallback.is_none() {
            access.insert(
                key.to_owned(),
                Access {
                    revision,
                    value: Some(Zeroizing::new(value.to_owned())),
                },
            );
        }
        Ok(())
    }

    /// Private supervisor RPC. Namespaces are constructed here, never supplied
    /// by a plugin. Neither failures nor successful mutations echo credentials.
    pub fn extension_request(&self, request: &serde_json::Value) -> serde_json::Value {
        use serde_json::{json, Value};
        let run = || -> Result<Value, StorageError> {
            let extension = request["extension"].as_str().ok_or(StorageError::Missing)?;
            let prefix = format!("extension:{}:", json!([request["profile"], extension]));
            if request["operation"] == "keys" {
                let names: Vec<String> = self
                    .keys()?
                    .iter()
                    .filter_map(|slot| slot.strip_prefix(&prefix).map(str::to_owned))
                    .collect();
                return Ok(json!(names));
            }
            let key = request["key"].as_str().ok_or(StorageError::Missing)?;
            let slot = format!("{prefix}{key}");
            match request["operation"].as_str() {
                Some("get") => Ok(json!(self.get(&slot)?)),
                Some("set") => {
                    let value = request["value"].as_str().ok_or(StorageError::Missing)?;
                    self.write_secret(&slot, value, true)?;
                    Ok(Value::Null)
                }
                Some("delete") => {
                    let exists = self.has(&slot)?;
                    if exists {
                        self.delete_with(&slot, true, || {
                            keyring_entry(&slot)?.delete_credential()
                        })?;
                    }
                    Ok(json!(exists))
                }
                _ => Err(StorageError::Missing),
            }
        };
        let result = run();
        json!({"id":request["id"], "ok":result.is_ok(), "value":result.ok()})
    }

    pub fn delete(&self, key: &str) -> Result<(), StorageError> {
        self.delete_with(key, false, || keyring_entry(key)?.delete_credential())
    }

    fn delete_with(
        &self,
        key: &str,
        require_keyring: bool,
        remove: impl FnOnce() -> keyring::Result<()>,
    ) -> Result<(), StorageError> {
        let mut access = self.access.lock();
        if self.use_keyring && self.has(key)? && self.get_plain(key)?.is_none() {
            match with_keyring(remove) {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(err) if require_keyring || cfg!(target_os = "macos") => return Err(err.into()),
                Err(_) => {}
            }
        }
        access.remove(key);
        self.delete_plain(key)
    }

    /// Reads a value the local index owns outright, never touching the keyring.
    ///
    /// Not everything a caller wants to persist is a secret. Base URLs, feature
    /// switches and opt-in flags are ordinary settings; routing them through
    /// the OS keyring buys no protection and costs the user an access prompt
    /// every time the app is rebuilt and re-signed.
    pub fn get_plain(&self, key: &str) -> Result<Option<String>, StorageError> {
        let db = self.db.lock();
        let mut stmt = db.prepare("SELECT fallback FROM secret_index WHERE key = ?1")?;
        let row: Option<Vec<u8>> = stmt.query_row(params![key], |r| r.get(0)).ok().flatten();
        Ok(row.and_then(|bytes| String::from_utf8(bytes).ok()))
    }

    /// Stores a non-secret value in the local index only. See [`Self::get_plain`].
    pub fn set_plain(&self, key: &str, value: &str) -> Result<(), StorageError> {
        let db = self.db.lock();
        db.execute(
            "INSERT OR REPLACE INTO secret_index(key, fallback, updated_at) VALUES (?1, ?2, ?3)",
            params![key, Some(value.as_bytes().to_vec()), now_millis()],
        )?;
        Ok(())
    }

    /// Removes a non-secret value. See [`Self::get_plain`].
    pub fn delete_plain(&self, key: &str) -> Result<(), StorageError> {
        let db = self.db.lock();
        db.execute("DELETE FROM secret_index WHERE key = ?1", params![key])?;
        Ok(())
    }

    /// Reports whether a value was ever stored, without reading it.
    ///
    /// The index tracks every key regardless of which backend holds the value,
    /// so callers can skip a keyring lookup — and its access prompt — for keys
    /// that were never set.
    pub fn has(&self, key: &str) -> Result<bool, StorageError> {
        let db = self.db.lock();
        let mut stmt = db.prepare("SELECT 1 FROM secret_index WHERE key = ?1")?;
        Ok(stmt.query_row(params![key], |_| Ok(())).is_ok())
    }

    pub fn keys(&self) -> Result<Vec<String>, StorageError> {
        let db = self.db.lock();
        let mut stmt = db.prepare("SELECT key FROM secret_index ORDER BY key")?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    }
}

fn keyring_entry(key: &str) -> keyring::Result<keyring::Entry> {
    keyring::Entry::new(SERVICE_NAME, key)
}

fn now_millis() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis()),
    )
    .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Non-secret values must survive a round trip without the keyring being
    /// involved at all — that is the whole point of the plain API.
    #[test]
    fn plain_values_round_trip_without_the_keyring() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = SecretStorage::open_without_keyring(tmp.path().join("secrets.db")).unwrap();

        assert_eq!(storage.get_plain("sidex.baseurl.ollama").unwrap(), None);
        storage
            .set_plain("sidex.baseurl.ollama", "http://127.0.0.1:11434/v1")
            .unwrap();
        assert_eq!(
            storage
                .get_plain("sidex.baseurl.ollama")
                .unwrap()
                .as_deref(),
            Some("http://127.0.0.1:11434/v1")
        );

        storage.delete_plain("sidex.baseurl.ollama").unwrap();
        assert_eq!(storage.get_plain("sidex.baseurl.ollama").unwrap(), None);
    }

    /// `has` answers from the index alone, so callers can avoid a keyring read
    /// — and its access prompt — for keys that were never set.
    #[test]
    fn has_reports_presence_without_reading_the_value() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = SecretStorage::open_without_keyring(tmp.path().join("secrets.db")).unwrap();

        assert!(!storage.has("sidex.apikey.openai").unwrap());
        storage.set("sidex.apikey.openai", "sk-test").unwrap();
        assert!(storage.has("sidex.apikey.openai").unwrap());
    }

    /// An unset secret must resolve to `None` without consulting the keyring.
    #[test]
    fn unset_secret_short_circuits_before_the_keyring() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = SecretStorage::open(tmp.path().join("secrets.db")).unwrap();

        assert_eq!(storage.get("sidex.apikey.never-set").unwrap(), None);
    }

    #[test]
    fn sqlite_fallback_round_trips() {
        let tmp = tempfile::tempdir().unwrap();
        let db_path = tmp.path().join("secrets.db");
        // Exercise the actual fallback, even on a host with an unlocked keyring.
        let storage = SecretStorage::open_without_keyring(db_path).unwrap();
        storage.set("unit-test-key", "unit-test-value").unwrap();
        assert_eq!(
            storage.get_plain("unit-test-key").unwrap().as_deref(),
            Some("unit-test-value")
        );
        let keys = storage.keys().unwrap();
        assert!(keys.iter().any(|k| k == "unit-test-key"));

        storage.delete("unit-test-key").unwrap();
        let keys = storage.keys().unwrap();
        assert!(!keys.iter().any(|k| k == "unit-test-key"));
    }
}

#[cfg(test)]
mod access_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const API: &str = "sidex.apikey.test";

    fn indexed() -> (tempfile::TempDir, SecretStorage) {
        let dir = tempfile::tempdir().unwrap();
        let store = SecretStorage::open(dir.path().join("state.db")).unwrap();
        store
            .db
            .lock()
            .execute("INSERT INTO secret_index VALUES (?1, NULL, 1)", [API])
            .unwrap();
        (dir, store)
    }

    #[test]
    fn failed_extension_deletion_preserves_the_keychain_index() {
        let (_dir, store) = indexed();
        assert!(store
            .delete_with(API, true, || {
                Err(keyring::Error::NoStorageAccess(Box::new(
                    std::io::Error::other("locked"),
                )))
            })
            .is_err());
        assert!(store.has(API).unwrap());
        store
            .delete_with(API, true, || Err(keyring::Error::NoEntry))
            .unwrap();
        assert!(!store.has(API).unwrap());
    }

    #[test]
    fn indexed_keys_unavailable_during_preload_can_recover_without_another_prompt() {
        for failure in [
            Err(
                keyring::Error::NoStorageAccess(Box::new(std::io::Error::other("unavailable")))
                    .into(),
            ),
            Err(keyring::Error::NoEntry.into()),
            Ok(" ".to_string()),
        ] {
            let (_dir, store) = indexed();
            store.preload_with(&[API], |_| vec![failure]).unwrap();
            assert!(store.needs_unlock(API));
            assert!(store.retry_locked_with(API, |interactive| {
                assert!(!interactive);
                Ok("recovered".into())
            }));
            assert_eq!(store.get_silent(API).unwrap().as_deref(), Some("recovered"));
        }
    }

    #[test]
    fn an_unavailable_indexed_key_stays_retryable_after_an_unsuccessful_unlock() {
        let (_dir, store) = indexed();
        let absent = |_| Err(keyring::Error::NoEntry.into());
        let _ = store.read_with(API, false, absent);
        assert!(store.needs_unlock(API));
        let _ = store.read_with(API, true, absent);
        assert!(store.needs_unlock(API));
        let _ = store.read_with(API, true, |_| Ok(String::new()));
        assert!(store.needs_unlock(API));
        assert_eq!(
            store
                .read_with(API, true, |_| Ok("restored".into()))
                .unwrap()
                .as_deref(),
            Some("restored")
        );
        assert!(!store.needs_unlock(API));
    }

    #[test]
    fn missing_extension_secrets_still_return_none_after_a_cancelled_read() {
        let (_dir, store) = indexed();
        store
            .db
            .lock()
            .execute("INSERT INTO secret_index VALUES ('extension', NULL, 1)", [])
            .unwrap();
        assert!(store
            .read_with("extension", true, |_| Err(StorageError::Locked))
            .is_err());
        assert_eq!(
            store
                .read_with("extension", true, |_| Err(keyring::Error::NoEntry.into()))
                .unwrap(),
            None
        );
    }

    #[test]
    fn busy_startup_keys_wait_for_retry_instead_of_falling_through() {
        let (_dir, store) = indexed();
        store
            .preload_with(&[API], |_| vec![Err(StorageError::Busy)])
            .unwrap();
        assert!(store.needs_unlock(API));
        assert!(matches!(store.get_silent(API), Err(StorageError::Locked)));
    }

    #[test]
    fn one_batch_only_loads_required_indexed_keys_and_reuses_results() {
        let (_dir, store) = indexed();
        for key in ["second", "disabled", "extension"] {
            store
                .db
                .lock()
                .execute("INSERT INTO secret_index VALUES (?1, NULL, 1)", [key])
                .unwrap();
        }
        store.set_plain("flag", "1").unwrap();
        let keys = [API, API, "second", "unconfigured", "flag"];
        let mut batches = 0;
        for _ in 0..2 {
            store
                .preload_with(&keys, |slots| {
                    batches += 1;
                    assert_eq!(slots, [API, "second"]);
                    vec![Ok("saved".into()), Err(StorageError::Locked)]
                })
                .unwrap();
        }
        assert_eq!(batches, 1);
        assert_eq!(store.get_silent(API).unwrap().as_deref(), Some("saved"));
        assert!(store.needs_unlock("second"));
        assert!(matches!(
            store.get_silent("second"),
            Err(StorageError::Locked)
        ));
        assert_eq!(
            store
                .read_with("extension", true, |allow| {
                    assert!(allow);
                    Ok("later".into())
                })
                .unwrap()
                .as_deref(),
            Some("later")
        );
        assert_eq!(store.get_plain(API).unwrap(), None);
        store
            .db
            .lock()
            .execute("UPDATE secret_index SET updated_at=2 WHERE key=?1", [API])
            .unwrap();
        store
            .preload_with(&keys, |slots| {
                assert_eq!(slots, [API]);
                vec![Ok("updated".into())]
            })
            .unwrap();
        assert_eq!(store.get_silent(API).unwrap().as_deref(), Some("updated"));
    }

    #[test]
    fn independent_backup_slots_invalidate_across_windows_and_failures_are_retryable() {
        let dir = tempfile::tempdir().unwrap();
        let open = || BackupKeyring::new(dir.path().join("state.vscdb"));
        let vault = open();
        let other = open();
        assert!(vault
            .read_with("grant", || Err(StorageError::Locked))
            .is_err());
        let read = || vault.read_with("grant", || Ok("first".into())).unwrap();
        assert_eq!(read().as_deref(), Some("first"));
        assert_eq!(
            vault
                .read_with("grant", || panic!("duplicate"))
                .unwrap()
                .as_deref(),
            Some("first")
        );
        assert_eq!(
            vault
                .read_with("key", || Ok("separate".into()))
                .unwrap()
                .as_deref(),
            Some("separate")
        );
        other.changed("grant", Some("second")).unwrap();
        assert_eq!(
            other
                .read_with("grant", || panic!("write-through"))
                .unwrap()
                .as_deref(),
            Some("second")
        );
        assert_eq!(
            vault
                .read_with("grant", || Ok("second".into()))
                .unwrap()
                .as_deref(),
            Some("second")
        );
        other.changed("grant", None).unwrap();
        assert_eq!(
            vault
                .read_with("grant", || Err(keyring::Error::NoEntry.into()))
                .unwrap(),
            None
        );
        assert_eq!(
            vault
                .read_with("key", || panic!("unrelated"))
                .unwrap()
                .as_deref(),
            Some("separate")
        );
    }

    #[test]
    fn silent_reads_never_request_ui_and_rejection_cannot_replace_a_saved_secret() {
        let (_dir, store) = indexed();
        let attempts = AtomicUsize::new(0);
        let read = |interactive| {
            if interactive {
                attempts.fetch_add(1, Ordering::Relaxed);
            }
            Err(StorageError::Locked)
        };
        assert!(store.has(API).unwrap());
        assert!(!store.needs_unlock(API));
        for _ in 0..4 {
            assert!(matches!(
                store.read_with(API, false, read),
                Err(StorageError::Locked)
            ));
        }
        assert!(store.needs_unlock(API));
        assert_eq!(attempts.load(Ordering::Relaxed), 0);
        assert!(store.read_with(API, true, read).is_err());
        assert_eq!(attempts.load(Ordering::Relaxed), 1);
        assert!(store.needs_unlock(API));
        assert!(store.has(API).unwrap());
        assert_eq!(store.get_plain(API).unwrap(), None);
    }

    #[test]
    fn locked_items_wait_for_unlock_or_an_index_revision_before_retrying() {
        let (_dir, store) = indexed();
        assert!(matches!(
            store.read_with(API, false, |_| Err(StorageError::Locked)),
            Err(StorageError::Locked)
        ));
        assert!(matches!(
            store.read_with(API, false, |_| panic!("repeated background read")),
            Err(StorageError::Locked)
        ));
        store
            .db
            .lock()
            .execute("UPDATE secret_index SET updated_at=2 WHERE key=?1", [API])
            .unwrap();
        assert_eq!(
            store
                .read_with(API, false, |interactive| {
                    assert!(!interactive);
                    Ok("updated".to_string())
                })
                .unwrap()
                .as_deref(),
            Some("updated")
        );
        assert!(!store.needs_unlock(API));
    }

    #[test]
    fn retry_recovers_a_startup_lock_once_without_prompting() {
        let (_dir, store) = indexed();
        assert!(!store.retry_locked_with(API, |_| panic!("not locked")));
        assert!(matches!(
            store.read_with(API, false, |_| Err(StorageError::Locked)),
            Err(StorageError::Locked)
        ));
        assert!(!store.retry_locked_with(API, |interactive| {
            assert!(!interactive);
            Err(StorageError::Locked)
        }));
        assert!(store.needs_unlock(API));
        let recovered = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    if store.retry_locked_with(API, |interactive| {
                        assert!(!interactive);
                        Ok("restored".to_string())
                    }) {
                        recovered.fetch_add(1, Ordering::Relaxed);
                    }
                });
            }
        });
        assert_eq!(recovered.load(Ordering::Relaxed), 1);
        assert!(!store.needs_unlock(API));
        assert_eq!(
            store
                .read_with(API, false, |_| panic!())
                .unwrap()
                .as_deref(),
            Some("restored")
        );
        assert_eq!(store.get_plain(API).unwrap(), None);
    }

    #[test]
    fn retry_never_revives_a_removed_key_or_loses_a_lock_on_error() {
        let (_dir, store) = indexed();
        let _ = store.read_with(API, false, |_| Err(StorageError::Locked));
        assert!(!store.retry_locked_with(API, |_| Err(StorageError::Busy)));
        assert!(store.needs_unlock(API));
        assert!(!store.retry_locked_with(API, |_| Ok("  ".into())));
        assert!(store.needs_unlock(API));
        store.delete_plain(API).unwrap();
        assert!(!store.retry_locked_with(API, |_| panic!("removed")));
        assert!(!store.needs_unlock(API));
    }

    #[test]
    fn concurrent_requests_share_one_approval_and_respect_other_windows_edits() {
        let (dir, store) = indexed();
        let attempts = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    let value = store
                        .read_with(API, true, |interactive| {
                            assert!(interactive);
                            attempts.fetch_add(1, Ordering::Relaxed);
                            Ok("first".to_owned())
                        })
                        .unwrap();
                    assert_eq!(value.as_deref(), Some("first"));
                });
            }
        });
        assert_eq!(attempts.load(Ordering::Relaxed), 1);
        assert!(!store.needs_unlock(API));
        assert_eq!(
            store
                .read_with(API, false, |_| panic!())
                .unwrap()
                .as_deref(),
            Some("first")
        );
        let other = SecretStorage::open_without_keyring(dir.path().join("state.db")).unwrap();
        other.set(API, "second").unwrap();
        assert_eq!(
            store
                .read_with(API, false, |_| panic!())
                .unwrap()
                .as_deref(),
            Some("second")
        );
        other.delete(API).unwrap();
        assert!(store.read_with(API, false, |_| panic!()).unwrap().is_none());
    }

    #[test]
    fn an_unset_or_sqlite_only_entry_never_queries_the_os() {
        let (_dir, store) = indexed();
        let slot = "sidex.apikey.other";
        assert!(store
            .read_with(slot, false, |_| panic!())
            .unwrap()
            .is_none());
        store.set_plain(slot, "existing fallback").unwrap();
        assert_eq!(
            store
                .read_with(slot, false, |_| panic!())
                .unwrap()
                .as_deref(),
            Some("existing fallback")
        );
    }
}

#[cfg(test)]
mod extension_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extension_operations_survive_reopen_and_cannot_access_other_namespaces() {
        let root = tempfile::tempdir().unwrap();
        let db = root.path().join("state");
        let store = SecretStorage::open_without_keyring(db.clone()).unwrap();
        store.set_plain("provider", "private").unwrap();
        let mut request = json!({"id":"1", "operation":"set", "profile":null, "extension":"test.foo", "key":"provider", "value":"line\n秘密"});
        assert_eq!(store.extension_request(&request)["ok"], true);
        assert_eq!(store.get("provider").unwrap().as_deref(), Some("private"));
        drop(store);
        let store = SecretStorage::open_without_keyring(db).unwrap();
        request["operation"] = json!("get");
        assert_eq!(store.extension_request(&request)["value"], "line\n秘密");
        request["profile"] = json!("second");
        assert_eq!(store.extension_request(&request)["value"], json!(null));
        request["profile"] = json!(null);
        request["operation"] = json!("keys");
        request["extension"] = json!("test.fo");
        assert_eq!(store.extension_request(&request)["value"], json!([]));
        request["extension"] = json!("test.foo");
        assert_eq!(
            store.extension_request(&request)["value"],
            json!(["provider"])
        );
        request["operation"] = json!("delete");
        assert_eq!(store.extension_request(&request)["ok"], true);
        request["operation"] = json!("get");
        assert_eq!(store.extension_request(&request)["value"], json!(null));
        request["operation"] = json!("set");
        request["extension"] = json!(null);
        assert_eq!(store.extension_request(&request)["ok"], false);
    }
}
