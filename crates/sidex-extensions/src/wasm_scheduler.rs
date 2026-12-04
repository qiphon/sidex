//! Per-provider execution lanes. Never hold the registry lock during work.
use std::{collections::BTreeMap, sync::{Arc, Mutex, RwLock, atomic::{AtomicBool, Ordering}}};

/// An independently locked provider instance. Registry owners can clone an
/// Arc to a slot, release their registry lock and safely execute the provider.
pub struct ProviderSlot<T> {
    languages: Vec<String>,
    active: AtomicBool,
    value: Mutex<T>,
}

impl<T> ProviderSlot<T> {
    pub fn new(languages: Vec<String>, value: T) -> Self { Self { languages, active: AtomicBool::new(true), value: Mutex::new(value) } }
    pub fn lock(&self) -> std::sync::MutexGuard<'_, T> { self.value.lock().unwrap_or_else(std::sync::PoisonError::into_inner) }
    pub fn lock_active(&self) -> Option<std::sync::MutexGuard<'_, T>> {
        let guard = self.lock();
        self.active.load(Ordering::Acquire).then_some(guard)
    }
    pub fn matches_language(&self, language: &str) -> bool {
        self.active.load(Ordering::Acquire) && (self.languages.is_empty() || self.languages.iter().any(|id| id == language || id == "*"))
    }
    pub fn deactivate(&self) { self.active.store(false, Ordering::Release); }
}

struct Lane {
    languages: Vec<String>,
    active: AtomicBool,
    execution: Mutex<()>,
}

#[derive(Default)]
pub struct ProviderScheduler {
    lanes: RwLock<BTreeMap<String, Arc<Lane>>>,
}

impl ProviderScheduler {
    pub fn new() -> Self { Self::default() }
    pub fn register(&self, id: &str, languages: &[&str]) -> Result<(), String> {
        let mut lanes = self.lanes.write().map_err(|_| "provider registry poisoned")?;
        if lanes.contains_key(id) { return Err(format!("provider already registered: {id}")); }
        lanes.insert(id.to_owned(), Arc::new(Lane { languages: languages.iter().map(|v| (*v).to_owned()).collect(), active: AtomicBool::new(true), execution: Mutex::new(()) }));
        Ok(())
    }
    pub fn matching(&self, language: &str) -> Vec<String> {
        self.lanes.read().unwrap_or_else(std::sync::PoisonError::into_inner).iter()
            .filter(|(_, lane)| lane.active.load(Ordering::Acquire) && lane.languages.iter().any(|v| v == language || v == "*"))
            .map(|(id, _)| id.clone()).collect()
    }
    pub fn unregister(&self, id: &str) -> Result<(), String> {
        let lane = self.lanes.write().map_err(|_| "provider registry poisoned")?.remove(id).ok_or_else(|| format!("unknown provider: {id}"))?;
        lane.active.store(false, Ordering::Release);
        Ok(())
    }
    pub fn run<T>(&self, id: &str, task: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        self.run_cancellable(id, &AtomicBool::new(false), task)
    }
    pub fn run_cancellable<T>(&self, id: &str, cancelled: &AtomicBool, task: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let lane = self.lanes.read().map_err(|_| "provider registry poisoned")?.get(id).cloned().ok_or_else(|| format!("unknown provider: {id}"))?;
        let _guard = lane.execution.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if cancelled.load(Ordering::Acquire) || !lane.active.load(Ordering::Acquire) { return Err(format!("provider request cancelled: {id}")); }
        task()
    }
}
