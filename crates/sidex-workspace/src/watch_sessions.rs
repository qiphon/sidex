//! Desktop file watches. Exact root sets and recursion modes share one OS watcher.
//! Each subscription has its own filters, debounce window and lifetime.
use globset::{Glob, GlobSet, GlobSetBuilder};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU32, Ordering},
    Arc, Mutex, Weak,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

const BATCH_SIZE: usize = 256;
const RETIRED: &str = "Watch registration cancelled because the window closed or reloaded";
// A late batch from a previous page must not match a new subscription on reload.
static NEXT_ID: AtomicU32 = AtomicU32::new(0);
/// Maximum file size to read content for (100KB)
const MAX_FILE_CONTENT_SIZE: u64 = 100 * 1024;

/// Default debounce duration in milliseconds
const DEFAULT_DEBOUNCE_MS: u64 = 100;

/// Options for configuring file watching behavior
#[derive(Debug, Deserialize)]
pub struct WatchOptions {
    /// Whether to watch directories recursively
    pub recursive: bool,
    /// Debounce delay in milliseconds (default: 100)
    pub debounce_ms: Option<u64>,
    /// File extensions to watch (e.g., `["ts", "js", "json"]`). None = all files.
    pub file_extensions: Option<Vec<String>>,
    /// Ignore patterns (gitignore-style, e.g., `["node_modules", ".git", "*.log"]`)
    pub ignore_patterns: Option<Vec<String>>,
    /// Whether to include file content in change events (for small files only)
    pub emit_content: Option<bool>,
}

impl WatchOptions {
    fn debounce_duration(&self) -> Duration {
        Duration::from_millis(self.debounce_ms.unwrap_or(DEFAULT_DEBOUNCE_MS))
    }

    fn should_emit_content(&self) -> bool {
        self.emit_content.unwrap_or(false)
    }

    fn recursive_mode(&self) -> RecursiveMode {
        if self.recursive {
            RecursiveMode::Recursive
        } else {
            RecursiveMode::NonRecursive
        }
    }
}

/// Individual file system event
#[derive(Debug, Clone, Serialize)]
pub struct WatchEvent {
    /// Absolute path to the file/directory
    pub path: String,
    /// Event kind: "created", "modified", "deleted", "renamed"
    pub kind: String,
    /// Whether this is a directory
    pub is_dir: bool,
    /// File content (only if `emit_content` is true and file is small enough)
    pub content: Option<String>,
}

/// Batch of watch events sent to frontend
#[derive(Debug, Clone, Serialize)]
pub struct WatchEventBatch {
    /// Watch session ID
    pub watch_id: u32,
    /// Events in this batch
    pub events: Vec<WatchEvent>,
    /// Unix timestamp (milliseconds)
    pub timestamp: u64,
}

type Roots = (Vec<PathBuf>, bool);
type Subscribers = Arc<Mutex<HashMap<u32, Arc<Subscription>>>>;

#[derive(Default)]
struct Source {
    // Only callers attaching to the same roots wait for registration. The
    // callback can run during watch() and must never take the watcher lock.
    watcher: Mutex<Option<RecommendedWatcher>>,
    subscribers: Subscribers,
}

impl Source {
    fn attach(
        &self,
        paths: &[PathBuf],
        mode: RecursiveMode,
        id: u32,
        sub: Arc<Subscription>,
    ) -> Result<(), String> {
        let mut native = self.watcher.lock().map_err(|e| e.to_string())?;
        if sub.registrations.is_closed() {
            return Err(RETIRED.into());
        }
        if native.is_none() {
            let subscribers = Arc::clone(&self.subscribers);
            let mut watcher = RecommendedWatcher::new(
                move |event: Result<Event, notify::Error>| {
                    let Ok(event) = event else { return };
                    // Reads by the indexer, or by our own content reader, are not edits.
                    if matches!(event.kind, EventKind::Access(_)) {
                        return;
                    }
                    let targets: Vec<_> = subscribers
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .values()
                        .cloned()
                        .collect();
                    for target in targets {
                        target.enqueue(&event);
                    }
                },
                Config::default(),
            )
            .map_err(|e| e.to_string())?;
            for path in paths {
                if sub.registrations.is_closed() {
                    return Err(RETIRED.into());
                }
                watcher
                    .watch(path, mode)
                    .map_err(|e| format!("Failed to watch '{}': {e}", path.display()))?;
            }
            *native = Some(watcher);
        }
        self.subscribers
            .lock()
            .map_err(|e| e.to_string())?
            .insert(id, sub);
        Ok(())
    }
}

#[derive(Default)]
struct Pending {
    paths: HashMap<PathBuf, EventKind>,
    last: Option<Instant>,
}

struct Subscription {
    registrations: Arc<Semaphore>,
    ignore: Mutex<Option<GlobSet>>,
    extensions: Option<HashSet<String>>,
    pending: Mutex<Pending>,
    ready: Notify,
}

impl Subscription {
    fn enqueue(&self, event: &Event) {
        if self.registrations.is_closed() {
            return;
        }
        let ignore = self
            .ignore
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let empty = pending.paths.is_empty();
        for path in &event.paths {
            if extension_matches(path, self.extensions.as_ref())
                && !should_ignore(path, ignore.as_ref())
            {
                pending.paths.insert(path.clone(), event.kind);
                pending.last = Some(Instant::now());
            }
        }
        if empty && !pending.paths.is_empty() {
            self.ready.notify_one();
        }
    }

    async fn deliver(
        &self,
        id: u32,
        delay: Duration,
        content: bool,
        emit: impl Fn(WatchEventBatch),
    ) {
        loop {
            self.ready.notified().await;
            // Flush even during continuous Gradle builds. No periodic wakeups when idle.
            let deadline = Instant::now() + delay.saturating_mul(4);
            let paths = loop {
                let next = {
                    let mut pending = self
                        .pending
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let next = (pending.last.unwrap_or_else(Instant::now) + delay).min(deadline);
                    if pending.paths.len() >= BATCH_SIZE || next <= Instant::now() {
                        break std::mem::take(&mut pending.paths);
                    }
                    next
                };
                tokio::time::sleep_until(next).await;
            };
            let mut paths = paths.into_iter();
            while paths.len() > 0 {
                let chunk: Vec<_> = paths.by_ref().take(BATCH_SIZE).collect();
                let Ok(events) = tokio::task::spawn_blocking(move || {
                    chunk
                        .into_iter()
                        .map(|(path, kind)| WatchEvent {
                            is_dir: path.is_dir(),
                            content: maybe_read_content(&path, content && !is_deletion(kind)),
                            path: path.to_string_lossy().into_owned(),
                            kind: event_kind_to_string(kind),
                        })
                        .collect()
                })
                .await
                else {
                    return;
                };
                if self.registrations.is_closed() {
                    return;
                }
                let millis = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis();
                emit(WatchEventBatch {
                    watch_id: id,
                    events,
                    timestamp: u64::try_from(millis).unwrap_or(u64::MAX),
                });
            }
        }
    }
}

struct Session {
    id: u32,
    source: Arc<Source>,
    sub: Arc<Subscription>,
    worker: tokio::task::JoinHandle<()>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.worker.abort();
        self.source
            .subscribers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.id);
    }
}

pub struct WatchStore {
    registrations: Arc<Semaphore>,
    sessions: Mutex<HashMap<u32, Session>>,
    sources: Mutex<HashMap<Roots, Weak<Source>>>,
}

impl Default for WatchStore {
    fn default() -> Self {
        Self {
            registrations: Arc::new(Semaphore::new(2)),
            sessions: Mutex::default(),
            sources: Mutex::default(),
        }
    }
}

impl WatchStore {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Inotify walks a tree to register its directories. Limit concurrent walks
    /// before taking a shared blocking slot, leaving room for cheap file watches.
    /// Native subtree watchers such as `FSEvents` need no additional limit.
    pub async fn reserve_recursive(
        &self,
        recursive: bool,
    ) -> Result<Option<OwnedSemaphorePermit>, String> {
        if self.registrations.is_closed() {
            return Err(RETIRED.into());
        }
        if recursive && cfg!(any(target_os = "linux", target_os = "android")) {
            return self
                .registrations
                .clone()
                .acquire_owned()
                .await
                .map(Some)
                .map_err(|_| RETIRED.into());
        }
        Ok(None)
    }

    /// Cancel queued starts immediately. The caller runs the returned cleanup
    /// off the UI thread, even if another start is still inside native `watch()`.
    pub fn retire(self: Arc<Self>) -> impl FnOnce() + Send + 'static {
        self.registrations.close();
        move || {
            let sessions = std::mem::take(
                &mut *self
                    .sessions
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            );
            drop(sessions);
        }
    }

    /// Called on a blocking worker entered into the desktop Tokio runtime.
    pub fn start(
        &self,
        paths: &[String],
        options: WatchOptions,
        emit: impl Fn(WatchEventBatch) + Send + 'static,
    ) -> Result<u32, String> {
        if self.registrations.is_closed() {
            return Err(RETIRED.into());
        }
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
        if paths.is_empty() {
            return Err("At least one path must be provided".into());
        }
        let mut roots: Vec<_> = paths
            .iter()
            .map(PathBuf::from)
            .filter(|p| p.exists())
            .collect();
        roots.sort_unstable();
        roots.dedup();
        if roots.is_empty() {
            return Err("No valid paths to watch".into());
        }
        let key = (roots, options.recursive);
        let source = {
            let mut sources = self.sources.lock().map_err(|e| e.to_string())?;
            sources.retain(|_, source| source.strong_count() != 0);
            if let Some(existing) = sources.get(&key).and_then(Weak::upgrade) {
                existing
            } else {
                let source = Arc::new(Source::default());
                sources.insert(key.clone(), Arc::downgrade(&source));
                source
            }
        };
        let delay = options.debounce_duration();
        let content = options.should_emit_content();
        let mode = options.recursive_mode();
        let sub = Arc::new(Subscription {
            registrations: Arc::clone(&self.registrations),
            ignore: Mutex::new(build_ignore_globset(
                options.ignore_patterns.as_deref().unwrap_or_default(),
            )?),
            extensions: options
                .file_extensions
                .map(|list| list.into_iter().map(|s| s.to_lowercase()).collect()),
            pending: Mutex::default(),
            ready: Notify::new(),
        });
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        source.attach(&key.0, mode, id, sub.clone())?;
        let worker_sub = Arc::clone(&sub);
        let worker =
            runtime.spawn(async move { worker_sub.deliver(id, delay, content, emit).await });
        let session = Session {
            id,
            source,
            sub,
            worker,
        };
        let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        // Retirement can race a long native registration. Never publish a
        // session after the cleanup worker has drained the registry.
        if self.registrations.is_closed() {
            return Err(RETIRED.into());
        }
        sessions.insert(id, session);
        Ok(id)
    }

    pub fn stop(&self, id: u32) -> Result<(), String> {
        let session = self
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .remove(&id)
            .ok_or_else(|| format!("Watch session {id} not found"))?;
        // The last drop may join a native thread. Never hold the session map here.
        drop(session);
        Ok(())
    }

    pub fn update_patterns(&self, id: u32, patterns: &[String]) -> Result<(), String> {
        let patterns = build_ignore_globset(patterns)?;
        let sub = self
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)
            .ok_or_else(|| format!("Watch session {id} not found"))?
            .sub
            .clone();
        *sub.ignore.lock().map_err(|e| e.to_string())? = patterns;
        Ok(())
    }

    pub fn list(&self) -> Result<Vec<u32>, String> {
        Ok(self
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .keys()
            .copied()
            .collect())
    }

    pub fn is_active(&self, id: u32) -> Result<bool, String> {
        Ok(self
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .contains_key(&id))
    }

    #[must_use]
    pub fn source_count(&self) -> usize {
        self.sources
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .filter(|s| s.strong_count() > 0)
            .count()
    }
}

/// Build a `GlobSet` from ignore patterns
fn build_ignore_globset(patterns: &[String]) -> Result<Option<GlobSet>, String> {
    if patterns.is_empty() {
        return Ok(None);
    }

    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        // Support both glob patterns and simple path patterns
        let glob = Glob::new(pattern).map_err(|e| format!("Invalid pattern '{pattern}': {e}"))?;
        builder.add(glob);
    }

    let globset = builder
        .build()
        .map_err(|e| format!("Failed to build globset: {e}"))?;
    Ok(Some(globset))
}

/// Check if a path should be ignored based on globset
fn should_ignore(path: &Path, ignore_globset: Option<&GlobSet>) -> bool {
    if let Some(globset) = ignore_globset {
        // Check the full path
        if globset.is_match(path) {
            return true;
        }
        // Check each component
        for component in path.components() {
            if let Some(name) = component.as_os_str().to_str() {
                if globset.is_match(name) {
                    return true;
                }
            }
        }
    }
    false
}

/// Check if file extension matches the allowed set
fn extension_matches(path: &Path, extensions: Option<&HashSet<String>>) -> bool {
    if let Some(exts) = extensions {
        if let Some(ext) = path.extension() {
            if let Some(ext_str) = ext.to_str() {
                return exts.contains(&ext_str.to_lowercase());
            }
        }
        false
    } else {
        true // No extension filter = match all
    }
}

/// Read file content if it should be emitted and is small enough
fn maybe_read_content(path: &Path, should_emit: bool) -> Option<String> {
    if !should_emit {
        return None;
    }

    let metadata = std::fs::metadata(path).ok()?;

    // Only read regular files (not directories, symlinks, etc.)
    if !metadata.is_file() {
        return None;
    }

    // Only read if file is small enough
    if metadata.len() > MAX_FILE_CONTENT_SIZE {
        return None;
    }

    // Try to read as UTF-8 text
    std::fs::read_to_string(path).ok()
}

/// Convert `EventKind` to string representation
fn event_kind_to_string(kind: EventKind) -> String {
    use notify::event::{CreateKind, EventKind, ModifyKind, RemoveKind, RenameMode};

    match kind {
        EventKind::Create(CreateKind::File | CreateKind::Any) => "created",
        EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_) | ModifyKind::Any) => {
            "modified"
        }
        EventKind::Remove(RemoveKind::File | RemoveKind::Any) => "deleted",
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) => "renamed_from",
        EventKind::Modify(ModifyKind::Name(RenameMode::To)) => "renamed_to",
        EventKind::Modify(ModifyKind::Name(_)) => "renamed",
        _ => "unknown",
    }
    .to_string()
}

/// Determine if an event is a deletion
fn is_deletion(kind: EventKind) -> bool {
    matches!(kind, EventKind::Remove(_))
}
