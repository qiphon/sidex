//! The only native password reader. A startup pass shares one silent
//! authorization scope. Individual reads later use the same access policy.
use super::{Access, StorageError};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension};
use std::collections::HashMap;
use std::path::PathBuf;
use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
use security_framework::item::{ItemClass, ItemSearchOptions, SearchResult};
#[cfg(target_os = "macos")]
use security_framework::os::macos::keychain::SecKeychain;

// macOS disables interaction process-wide. The startup pass nests individual
// reads on the same thread, but other threads must not inherit its policy.
#[cfg(target_os = "macos")]
static KEYRING: parking_lot::ReentrantMutex<()> = parking_lot::ReentrantMutex::new(());

pub(super) fn with_keyring<T>(operation: impl FnOnce() -> T) -> T {
    #[cfg(target_os = "macos")]
    let _guard = KEYRING.lock();
    operation()
}

pub fn with_silent_reads<T>(operation: impl FnOnce() -> T) -> Result<T, StorageError> {
    #[cfg(target_os = "macos")]
    let _guard = KEYRING
        .try_lock_for(std::time::Duration::from_millis(250))
        .ok_or(StorageError::Busy)?;
    #[cfg(target_os = "macos")]
    let _quiet = if SecKeychain::user_interaction_allowed().map_err(|_| StorageError::Locked)? {
        Some(SecKeychain::disable_user_interaction().map_err(|_| StorageError::Locked)?)
    } else {
        None
    };
    Ok(operation())
}

pub(super) fn read_keychain(
    entry: &keyring::Entry,
    interactive: bool,
) -> Result<String, StorageError> {
    if interactive {
        with_keyring(|| password(entry))
    } else {
        with_silent_reads(|| password(entry))?
    }
}

fn password(entry: &keyring::Entry) -> Result<String, StorageError> {
    match entry.get_password() {
        Ok(value) => Ok(value),
        #[cfg(target_os = "macos")]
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

#[cfg(any(target_os = "macos", test))]
fn exact_accounts(slots: &[&str], accounts: &[&str]) -> bool {
    slots.len() == accounts.len() && slots.iter().all(|slot| accounts.contains(slot))
}

#[cfg(any(target_os = "macos", test))]
fn order_passwords(slots: &[&str], items: Vec<(String, String)>) -> Option<Vec<String>> {
    let mut values: HashMap<_, _> = items.into_iter().collect();
    if values.len() != slots.len() {
        return None;
    }
    slots.iter().map(|slot| values.remove(*slot)).collect()
}

// A service-wide macOS password query is safe only when every account
// belongs to this startup request. Check metadata first. A mixed service
// (including disabled keys), unsupported query or locked item requires
// exact slot lookups, all still inside the same non-interactive scope.
#[cfg(target_os = "macos")]
fn macos_batch(service: &str, slots: &[&str]) -> Option<Vec<String>> {
    use security_framework::item::Limit;
    use security_framework::os::macos::keychain::SecPreferencesDomain;
    if slots.len() < 2 {
        return None;
    }
    let keychain = SecKeychain::default_for_domain(SecPreferencesDomain::User).ok()?;
    let mut query = ItemSearchOptions::new();
    query
        .keychains(&[keychain])
        .class(ItemClass::generic_password())
        .service(service)
        .case_insensitive(Some(false))
        .load_attributes(true)
        .limit(Limit::All);
    // Security.framework returns kSecAttrAccount and kSecValueData as
    // "acct" and "v_Data" in the simplified attribute dictionary.
    let accounts = query
        .search()
        .ok()?
        .iter()
        .map(|item| item.simplify_dict()?.remove("acct"))
        .collect::<Option<Vec<_>>>()?;
    if !exact_accounts(
        slots,
        &accounts.iter().map(String::as_str).collect::<Vec<_>>(),
    ) {
        return None;
    }
    let items = query
        .load_data(true)
        .search()
        .ok()?
        .iter()
        .map(|item| {
            let mut attrs = item.simplify_dict()?;
            Some((attrs.remove("acct")?, attrs.remove("v_Data")?))
        })
        .collect::<Option<Vec<_>>>()?;
    order_passwords(slots, items)
}

pub(super) fn read_batch(service: &str, slots: &[&str]) -> Vec<Result<String, StorageError>> {
    with_silent_reads(|| {
        #[cfg(target_os = "macos")]
        if let Some(values) = macos_batch(service, slots) {
            return values.into_iter().map(Ok).collect();
        }
        slots
            .iter()
            .map(|slot| password(&keyring::Entry::new(service, slot)?))
            .collect()
    })
    .unwrap_or_else(|_| slots.iter().map(|_| Err(StorageError::Locked)).collect())
}

const BACKUP: &str = "sidex-baidu-backup";

/// Backup items predate the app's secret index. Keep their namespace separate
/// and store only change counters in the shared database, never login data.
/// The backup runtime holds its cross-process lock around each operation.
pub struct BackupKeyring {
    db: Option<Connection>,
    cache: Mutex<HashMap<String, Access>>,
}

impl BackupKeyring {
    pub fn new(path: PathBuf) -> Self {
        let db = Connection::open(path)
            .and_then(|db| {
                db.execute_batch(
                    "CREATE TABLE IF NOT EXISTS backup_keyring_revision (
                slot TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
                )?;
                Ok(db)
            })
            .ok();
        Self {
            db,
            cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn read(&self, key: &str, interactive: bool) -> Result<Option<String>, StorageError> {
        self.read_with(key, || {
            read_keychain(&keyring::Entry::new(BACKUP, key)?, interactive)
        })
    }

    pub(super) fn read_with(
        &self,
        key: &str,
        load: impl FnOnce() -> Result<String, StorageError>,
    ) -> Result<Option<String>, StorageError> {
        let mut cache = self.cache.lock();
        let revision = self
            .db
            .as_ref()
            .and_then(|db| {
                db.query_row(
                    "SELECT revision FROM backup_keyring_revision WHERE slot=?1",
                    [key],
                    |row| row.get(0),
                )
                .optional()
                .ok()
            })
            .map(Option::unwrap_or_default);
        if let Some(entry) = cache.get(key).filter(|e| Some(e.revision) == revision) {
            return Ok(entry.value.as_ref().map(|s| s.to_string()));
        }
        cache.remove(key);
        let value = match load() {
            Ok(value) => Some(value),
            Err(StorageError::Keyring(keyring::Error::NoEntry)) => None,
            Err(err) => return Err(err),
        };
        if let Some(revision) = revision {
            cache.insert(
                key.to_owned(),
                Access {
                    revision,
                    value: value.clone().map(Zeroizing::new),
                },
            );
        }
        Ok(value)
    }

    pub fn write(&self, key: &str, value: Option<&str>) -> Result<(), StorageError> {
        let entry = keyring::Entry::new(BACKUP, key)?;
        self.write_with(key, value, || {
            with_keyring(|| match value {
                Some(raw) => entry.set_password(raw),
                None => match entry.delete_credential() {
                    Err(keyring::Error::NoEntry) => Ok(()),
                    result => result,
                },
            })
            .map_err(StorageError::from)
        })
    }

    #[cfg(test)]
    pub(super) fn changed(&self, key: &str, value: Option<&str>) -> Result<(), StorageError> {
        self.write_with(key, value, || Ok(()))
    }

    fn write_with(
        &self,
        key: &str,
        value: Option<&str>,
        save: impl FnOnce() -> Result<(), StorageError>,
    ) -> Result<(), StorageError> {
        let mut cache = self.cache.lock();
        cache.remove(key);
        // Invalidate before changing the vault. A cancelled write can cause
        // one extra read, but cannot leave another window using old credentials.
        let revision = self
            .db
            .as_ref()
            .map(|db| {
                db.query_row(
                    "INSERT INTO backup_keyring_revision VALUES (?1, 1) ON CONFLICT(slot)
             DO UPDATE SET revision=revision+1 RETURNING revision",
                    [key],
                    |row| row.get(0),
                )
            })
            .transpose()?;
        save()?;
        if let Some(revision) = revision {
            cache.insert(
                key.to_owned(),
                Access {
                    revision,
                    value: value.map(|s| Zeroizing::new(s.to_owned())),
                },
            );
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn claude_item() -> ItemSearchOptions {
    let mut query = ItemSearchOptions::new();
    query
        .class(ItemClass::generic_password())
        .service("Claude Code-credentials");
    query
}

/// Account discovery checks only existence. A disconnected account must
/// never cause `SideX` to read a third-party token.
pub fn claude_keychain_present() -> bool {
    #[cfg(target_os = "macos")]
    return with_silent_reads(|| {
        claude_item()
            .load_attributes(true)
            .search()
            .is_ok_and(|items| !items.is_empty())
    })
    .unwrap_or(false);
    #[cfg(not(target_os = "macos"))]
    false
}

#[cfg(any(target_os = "macos", test))]
#[derive(Default)]
struct LoginCache {
    checked: Option<std::time::Instant>,
    value: Option<Zeroizing<String>>,
}

#[cfg(any(target_os = "macos", test))]
impl LoginCache {
    fn read(
        &mut self,
        now: std::time::Instant,
        interactive: bool,
        load: impl FnOnce() -> Option<String>,
    ) -> Option<String> {
        if interactive
            || self
                .checked
                .is_none_or(|last| now.duration_since(last).as_secs() >= 60)
        {
            self.value = load().map(Zeroizing::new);
            self.checked = Some(now);
        }
        self.value.as_ref().map(|value| value.to_string())
    }
}

#[cfg(target_os = "macos")]
static CLAUDE: Mutex<LoginCache> = Mutex::new(LoginCache {
    checked: None,
    value: None,
});

pub fn forget_claude_login() {
    #[cfg(target_os = "macos")]
    {
        *CLAUDE.lock() = LoginCache::default();
    }
}

/// Only used by Connect or an opted-in account. The CLI can rotate this
/// credential independently, so coalesce launch-time reads for a short time.
pub fn claude_keychain_login(interactive: bool) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let read = || {
            CLAUDE
                .lock()
                .read(std::time::Instant::now(), interactive, || {
                    let result = claude_item()
                        .load_data(true)
                        .search()
                        .ok()?
                        .into_iter()
                        .next()?;
                    let SearchResult::Data(data) = result else {
                        return None;
                    };
                    String::from_utf8(data).ok()
                })
        };
        if interactive {
            with_keyring(read)
        } else {
            with_silent_reads(read).ok()?
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = interactive;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bulk_password_read_requires_an_exact_set_and_preserves_slot_order() {
        let allowed = ["active", "other"];
        assert!(!exact_accounts(&allowed, &["active", "disabled"]));
        assert!(!exact_accounts(&allowed, &["active", "active"]));
        assert!(!exact_accounts(&allowed, &["active"]));
        assert!(exact_accounts(&allowed, &["other", "active"]));
        let data = vec![("other".into(), "2".into()), ("active".into(), "1".into())];
        assert_eq!(order_passwords(&allowed, data).unwrap(), ["1", "2"]);
        let unexpected = vec![
            ("active".into(), "1".into()),
            ("private".into(), "3".into()),
        ];
        assert!(order_passwords(&allowed, unexpected).is_none());
    }

    #[test]
    fn repeated_cli_probes_do_not_reread_a_locked_entry_and_connect_can_retry() {
        let mut cache = LoginCache::default();
        let now = std::time::Instant::now();
        assert_eq!(cache.read(now, false, || None), None);
        assert_eq!(cache.read(now, false, || panic!("duplicate lookup")), None);
        let value = cache.read(now, true, || Some("new".into()));
        assert_eq!(value.as_deref(), Some("new"));
        assert_eq!(cache.read(now, false, || panic!("duplicate lookup")), value);
        let later = now + std::time::Duration::from_secs(61);
        assert_eq!(
            cache
                .read(later, false, || Some("rotated".into()))
                .as_deref(),
            Some("rotated")
        );
    }

    #[test]
    fn failed_backup_write_never_publishes_a_secret() {
        let dir = tempfile::tempdir().unwrap();
        let vault = BackupKeyring::new(dir.path().join("index"));
        assert!(vault
            .write_with("grant", Some("new"), || Err(StorageError::Locked))
            .is_err());
        let value = vault.read_with("grant", || Ok("original".into())).unwrap();
        assert_eq!(value.as_deref(), Some("original"));
    }
}
