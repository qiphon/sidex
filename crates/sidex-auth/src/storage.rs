//! Secret storage implementation.
//!
//! A layered design: the OS keyring is the primary store, and a local
//! `SQLite` table holds the canonical key list (since keyring APIs don't
//! support listing entries by service). Legacy fallback rows contain raw
//! bytes. A denied macOS Keychain request must never create such a row.

use std::{collections::HashMap, path::PathBuf};

use parking_lot::Mutex;
#[cfg(any(target_os = "macos", test))]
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
    #[cfg(any(target_os = "macos", test))]
    revision: i64,
    // None marks a credential waiting for an explicit unlock.
    value: Option<Zeroizing<String>>,
}

// SecKeychainSetUserInteractionAllowed is process-wide. Other Keychain
// operations (including backups) must not run inside the silent read scope.
#[cfg(target_os = "macos")]
static KEYRING: Mutex<()> = Mutex::new(());

pub fn with_keyring<T>(operation: impl FnOnce() -> T) -> T {
    #[cfg(target_os = "macos")]
    let _guard = KEYRING.lock();
    operation()
}

/// Read a backup vault entry without waiting for an unrelated permission dialog.
#[cfg(target_os = "macos")]
pub fn read_keyring_silent(entry: &keyring::Entry) -> Result<String, StorageError> {
    let _guard = KEYRING
        .try_lock_for(std::time::Duration::from_millis(250))
        .ok_or(StorageError::Busy)?;
    read_keychain(entry, false)
}

#[cfg(target_os = "macos")]
fn read_keychain(entry: &keyring::Entry, interactive: bool) -> Result<String, StorageError> {
    use security_framework::os::macos::keychain::SecKeychain;
    let _quiet = if !interactive
        && SecKeychain::user_interaction_allowed().map_err(|_| StorageError::Locked)?
    {
        Some(SecKeychain::disable_user_interaction().map_err(|_| StorageError::Locked)?)
    } else {
        None
    };
    match entry.get_password() {
        Ok(value) => Ok(value),
        Err(keyring::Error::PlatformFailure(err))
            if err
                .downcast_ref::<security_framework::base::Error>()
                .is_some_and(|e| matches!(e.code(), -25308 | -25315 | -25293 | -128)) =>
        {
            Err(StorageError::Locked)
        }
        Err(err) => Err(err.into()),
    }
}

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

    /// Recheck an earlier denial without showing UI. Only the caller that
    /// actually recovered a key needs to reload the local model server.
    pub fn retry_locked_silent(&self, key: &str) -> bool {
        #[cfg(target_os = "macos")]
        return self.retry_locked_with(key, |allow| {
            with_keyring(|| read_keychain(&keyring_entry(key)?, allow))
        });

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
        #[cfg(target_os = "macos")]
        return self.read_with(key, interactive, |allow| {
            with_keyring(|| read_keychain(&keyring_entry(key)?, allow))
        });

        #[cfg(not(target_os = "macos"))]
        {
            let _ = interactive;
            if !self.has(key)? {
                return Ok(None);
            }
            if let Ok(value) = keyring_entry(key)?.get_password() {
                return Ok(Some(value));
            }
            self.get_plain(key)
        }
    }

    #[cfg(any(target_os = "macos", test))]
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
        if let Some(entry) = access.get(key).filter(|entry| entry.revision == revision) {
            if let Some(value) = &entry.value {
                return Ok(Some(value.to_string()));
            }
            if !interactive {
                return Err(StorageError::Locked);
            }
        }
        access.remove(key);
        match load(interactive) {
            Ok(value) => {
                access.insert(
                    key.into(),
                    Access {
                        revision,
                        value: Some(Zeroizing::new(value.clone())),
                    },
                );
                Ok(Some(value))
            }
            Err(StorageError::Locked) => {
                access.insert(
                    key.into(),
                    Access {
                        revision,
                        value: None,
                    },
                );
                Err(StorageError::Locked)
            }
            Err(StorageError::Keyring(keyring::Error::NoEntry)) => Ok(None),
            Err(err) => Err(err),
        }
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        let mut access = self.access.lock();
        let fallback = if self.use_keyring {
            match with_keyring(|| keyring_entry(key)?.set_password(value)) {
                Ok(()) => None,
                Err(err) if cfg!(target_os = "macos") => return Err(err.into()),
                Err(_) => Some(value.as_bytes()),
            }
        } else {
            Some(value.as_bytes())
        };
        access.remove(key);
        self.db.lock().execute(
            "INSERT INTO secret_index(key, fallback, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET fallback=excluded.fallback,
             updated_at=MAX(secret_index.updated_at+1, excluded.updated_at)",
            params![key, fallback, now_millis()],
        )?;
        Ok(())
    }

    pub fn delete(&self, key: &str) -> Result<(), StorageError> {
        let mut access = self.access.lock();
        if self.use_keyring && self.has(key)? && self.get_plain(key)?.is_none() {
            match with_keyring(|| keyring_entry(key)?.delete_credential()) {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(err) if cfg!(target_os = "macos") => return Err(err.into()),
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
