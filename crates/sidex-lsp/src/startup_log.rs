use std::time::Instant;

/// Records failed process/protocol initialization on every early return.
pub(crate) struct StartupFailure {
    service: &'static str,
    started: Instant,
    completed: bool,
}

impl StartupFailure {
    pub(crate) fn new(service: &'static str, started: Instant) -> Self {
        Self { service, started, completed: false }
    }

    pub(crate) fn complete(mut self) {
        self.completed = true;
    }
}

impl Drop for StartupFailure {
    fn drop(&mut self) {
        if !self.completed {
            log::warn!(target: "sidex_navigation", "[Startup] service={} state=failed elapsed_ms={}", self.service, self.started.elapsed().as_millis());
        }
    }
}
