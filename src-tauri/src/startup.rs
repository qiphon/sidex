//! Bounded early startup events, replayed after the app logger is installed.
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

#[derive(Default)]
struct TraceState {
    enabled: bool,
    early: Vec<(bool, String)>,
}

fn trace_state() -> &'static Mutex<TraceState> {
    static TRACE: OnceLock<Mutex<TraceState>> = OnceLock::new();
    TRACE.get_or_init(|| Mutex::new(TraceState::default()))
}

fn write_event(service: &str, state: &str, elapsed_ms: u128) {
    let message = format!("[Startup] service={service} state={state} elapsed_ms={elapsed_ms}");
    let mut trace = trace_state().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if trace.enabled {
        if state == "failed" { log::warn!(target: "sidex_navigation", "{message}"); }
        else { log::info!(target: "sidex_navigation", "{message}"); }
    } else {
        eprintln!("{message}");
        if trace.early.len() < 256 { trace.early.push((state == "failed", message)); }
    }
}

pub fn enable_logging() {
    let mut trace = trace_state().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    trace.enabled = true;
    for (failed, message) in trace.early.drain(..) {
        if failed { log::warn!(target: "sidex_navigation", "{message}"); }
        else { log::info!(target: "sidex_navigation", "{message}"); }
    }
}

pub struct StartupScope {
    service: &'static str,
    started: Instant,
    finished: bool,
}

impl StartupScope {
    pub fn start(service: &'static str) -> Self {
        write_event(service, "starting", 0);
        Self { service, started: Instant::now(), finished: false }
    }

    pub fn ready(mut self) {
        self.finished = true;
        write_event(self.service, "ready", self.started.elapsed().as_millis());
    }

    pub fn failed(mut self) {
        self.finished = true;
        write_event(self.service, "failed", self.started.elapsed().as_millis());
    }
}

impl Drop for StartupScope {
    fn drop(&mut self) {
        if !self.finished { write_event(self.service, "failed", self.started.elapsed().as_millis()); }
    }
}

pub fn managed<T>(service: &'static str, create: impl FnOnce() -> T) -> T {
    let span = StartupScope::start(service);
    let value = create();
    span.ready();
    value
}

pub fn frontend_event(service: &str, state: &str, elapsed_ms: u64) {
    write_event(service, state, u128::from(elapsed_ms));
}

/// Only forward fixed lifecycle metadata, never child output containing secrets.
pub fn forward_child_event(line: &str) -> bool {
    let Some((_, event)) = line.split_once("[Startup] ") else { return false; };
    let mut parts = event.split_whitespace();
    let Some(service) = parts.next().and_then(|p| p.strip_prefix("service=")) else { return false; };
    let Some(state) = parts.next().and_then(|p| p.strip_prefix("state=")) else { return false; };
    let Some(elapsed) = parts.next().and_then(|p| p.strip_prefix("elapsed_ms=")).and_then(|p| p.parse::<u64>().ok()) else { return false; };
    if parts.next().is_some() || elapsed > 86_400_000 || !matches!(state, "starting" | "ready" | "failed") || !matches!(service, "extension-websocket" | "extension-worker" | "http" | "ai-directories" | "ai-pricing-scheduler" | "ai-state-store" | "ai-usage" | "ai-postgres" | "ai-sessions" | "ai-index" | "ai-api" | "ai-provider-stream" | "ai-provider-first-response") { return false; }
    frontend_event(service, state, elapsed);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_only_allowlisted_metadata() {
        assert!(forward_child_event("2026/12/05 12:00:00 [Startup] service=http state=ready elapsed_ms=17"));
        assert!(forward_child_event("[ext-host] [Startup] service=extension-worker state=starting elapsed_ms=0"));
        assert!(forward_child_event("[Startup] service=ai-provider-stream state=failed elapsed_ms=9"));
        assert!(forward_child_event("[Startup] service=ai-provider-first-response state=ready elapsed_ms=3"));
        for line in ["service=unknown state=ready elapsed_ms=1", "service=http state=unknown elapsed_ms=1", "service=http state=ready elapsed_ms=-1", "service=http state=ready elapsed_ms=86400001", "service=http state=ready elapsed_ms=1 extra=secret"] {
            assert!(!forward_child_event(&format!("[Startup] {line}")));
        }
    }
}
