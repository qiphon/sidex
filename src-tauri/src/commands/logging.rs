use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

/// Only accept fixed lifecycle metadata; never forward arbitrary webview logs,
/// document contents, credentials or error payloads to the persistent log.
#[tauri::command]
pub fn startup_report(service: String, state: String, elapsed_ms: u64) -> Result<(), String> {
    const SERVICES: &[&str] = &["frontend-entry", "workbench-restored", "first-text-editor", "frontend-boot", "nls", "workbench-modules", "rust-bridge", "workbench-services", "workbench", "extension-client", "extension-providers", "ai-chat-client", "highlight-theme-restore", "highlight-theme-load", "highlight-grammar-registration", "highlight-oniguruma", "highlight-grammar", "highlight-palette", "highlight-first-tokens", "highlight-worker", "highlight-worker-theme", "highlight-model-tokens", "definition-lookup", "definition-peek", "definition-preview", "definition-open-target", "quick-open-query", "quick-open-rank", "quick-open-open"];
    const VUE_SERVICES: &[&str] = &["vue-highlight-language", "vue-highlight-registration", "vue-highlight-fallback", "vue-highlight-grammar", "vue-highlight-first-tokens", "vue-highlight-model-tokens", "vue-highlight-model-no-support", "vue-highlight-model-too-large", "vue-highlight-model-waiting", "vue-highlight-model-language-mismatch", "vue-highlight-model-initial-state", "vue-highlight-worker", "vue-highlight-main-thread", "vue-highlight-embedded-html", "vue-highlight-embedded-ts", "vue-highlight-embedded-tsx", "vue-highlight-embedded-js", "vue-highlight-embedded-jsx", "vue-highlight-embedded-css", "vue-highlight-embedded-scss", "vue-highlight-palette", "vue-highlight-read-vue", "vue-highlight-parse-vue", "vue-highlight-read-html", "vue-highlight-parse-html", "vue-highlight-read-html-derivative", "vue-highlight-parse-html-derivative", "vue-highlight-read-ts", "vue-highlight-parse-ts", "vue-highlight-read-tsx", "vue-highlight-parse-tsx", "vue-highlight-read-js", "vue-highlight-parse-js", "vue-highlight-read-jsx", "vue-highlight-parse-jsx", "vue-highlight-read-css", "vue-highlight-parse-css", "vue-highlight-read-scss", "vue-highlight-parse-scss", "vue-highlight-read-js-regexp", "vue-highlight-parse-js-regexp", "vue-highlight-read-ts-doc", "vue-highlight-parse-ts-doc", "vue-highlight-read-jsx-doc", "vue-highlight-parse-jsx-doc", "vue-highlight-read-sassdoc", "vue-highlight-parse-sassdoc", "vue-highlight-model-sample-single-color", "vue-highlight-model-sample-multicolor"];
    const SELF_CHECK_SERVICES: &[&str] = &["self-check-local", "self-check-ai", "self-check-config", "self-check-export"];
    if !(SERVICES.contains(&service.as_str()) || VUE_SERVICES.contains(&service.as_str()) || SELF_CHECK_SERVICES.contains(&service.as_str())) || !matches!(state.as_str(), "starting" | "ready" | "failed") || elapsed_ms > 86_400_000 {
        return Err("invalid startup event".into());
    }
    crate::startup::frontend_event(&service, &state, elapsed_ms);
    Ok(())
}

/// The webview may only send known labels, never raw exception text.
#[tauri::command]
pub fn runtime_error_report(operation: &str, reason: &str) -> Result<(), String> {
    const OPERATIONS: &[&str] = &[
        "window.error", "window.rejection", "window.boot", "window.command",
        "file.stat", "file.list", "file.read", "file.write", "file.mkdir", "file.delete", "file.rename",
        "extension.bootstrap", "extension.connect", "extension.handshake", "extension.message", "extension.install",
        "terminal.spawn", "terminal.write", "debug.spawn", "debug.send",
        "update.bootstrap", "update.actions", "update.release", "update.download", "update.apply", "update.install",
        "self-check.ai", "self-check.export",
    ];
    const REASONS: &[&str] = &[
        "permission", "not-found", "disk-full", "timeout", "network", "rate-limit",
        "unauthorized", "forbidden", "signature", "invalid-data", "type-error", "unknown",
    ];
    if !OPERATIONS.contains(&operation) || !REASONS.contains(&reason) {
        return Err("invalid runtime error metadata".into());
    }
    log::error!(target: "sidex_navigation", "[SideXError] operation={operation} reason={reason}");
    Ok(())
}

const DEFAULT_MAX_LOG_SIZE: u64 = 10 * 1024 * 1024; // 10 MB

#[tauri::command]
pub fn self_check_startup_status() -> serde_json::Value {
    crate::startup::health_snapshot()
}
const DEFAULT_MAX_LOG_FILES: usize = 5;

pub struct LoggerStore {
    loggers: Mutex<HashMap<String, LoggerState>>,
    counter: Mutex<u32>,
}

struct LoggerState {
    filepath: PathBuf,
    level: u32,
    rotating: bool,
    max_size: u64,
    max_files: usize,
    use_formatters: bool,
}

impl LoggerState {
    fn rotate_if_needed(&self) -> Result<(), String> {
        if !self.rotating {
            return Ok(());
        }

        // Check if file exists and exceeds size limit
        if self.filepath.exists() {
            let metadata = fs::metadata(&self.filepath)
                .map_err(|e| format!("Failed to get log file metadata: {e}"))?;

            if metadata.len() >= self.max_size {
                self.rotate_logs()?;
            }
        }
        Ok(())
    }

    fn rotate_logs(&self) -> Result<(), String> {
        // Remove oldest log if we've hit the limit
        let oldest_log = self
            .filepath
            .with_extension(format!("log.{}", self.max_files));
        if oldest_log.exists() {
            fs::remove_file(&oldest_log)
                .map_err(|e| format!("Failed to remove oldest log: {e}"))?;
        }

        // Rotate existing logs: log.4 -> log.5, log.3 -> log.4, etc.
        for i in (1..self.max_files).rev() {
            let current = self.filepath.with_extension(format!("log.{i}"));
            let next = self.filepath.with_extension(format!("log.{}", i + 1));
            if current.exists() {
                fs::rename(&current, &next)
                    .map_err(|e| format!("Failed to rotate log {i}: {e}"))?;
            }
        }

        // Move current log to log.1
        if self.filepath.exists() {
            let rotated = self.filepath.with_extension("log.1");
            fs::rename(&self.filepath, &rotated)
                .map_err(|e| format!("Failed to rotate current log: {e}"))?;
        }

        Ok(())
    }

    fn format_message(&self, level: u32, message: &str) -> String {
        if !self.use_formatters {
            return message.to_string();
        }

        let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let level_str = match level {
            0 => "TRACE",
            1 => "DEBUG",
            2 => "INFO",
            3 => "WARN",
            4 => "ERROR",
            _ => "UNKNOWN",
        };
        format!("[{timestamp} {level_str}] {message}")
    }
}

impl LoggerStore {
    pub fn new() -> Self {
        Self {
            loggers: Mutex::new(HashMap::new()),
            counter: Mutex::new(0),
        }
    }
}

impl Default for LoggerStore {
    fn default() -> Self {
        Self::new()
    }
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn log_create_logger(
    state: tauri::State<'_, std::sync::Arc<LoggerStore>>,
    name: String,
    filepath: String,
    rotating: bool,
    donot_use_formatters: bool,
    level: u32,
) -> Result<String, String> {
    let path = PathBuf::from(&filepath);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).ok();
    }

    let mut counter = state.counter.lock().map_err(|e| e.to_string())?;
    *counter += 1;
    let id = format!("log-{name}-{counter}");

    let mut loggers = state.loggers.lock().map_err(|e| e.to_string())?;
    loggers.insert(
        id.clone(),
        LoggerState {
            filepath: path,
            level,
            rotating,
            max_size: DEFAULT_MAX_LOG_SIZE,
            max_files: DEFAULT_MAX_LOG_FILES,
            use_formatters: !donot_use_formatters,
        },
    );

    Ok(id)
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn log_write(
    state: tauri::State<'_, std::sync::Arc<LoggerStore>>,
    logger_id: String,
    level: u32,
    message: String,
) -> Result<(), String> {
    let loggers = state.loggers.lock().map_err(|e| e.to_string())?;
    let logger = loggers.get(&logger_id).ok_or("logger not found")?;
    if level < logger.level {
        return Ok(());
    }

    // Rotate if needed before writing
    logger.rotate_if_needed()?;

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&logger.filepath)
        .map_err(|e| format!("open log: {e}"))?;

    let formatted_message = logger.format_message(level, &message);
    writeln!(file, "{formatted_message}").map_err(|e| format!("write log: {e}"))?;
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn log_set_level(
    state: tauri::State<'_, std::sync::Arc<LoggerStore>>,
    logger_id: String,
    level: u32,
) -> Result<(), String> {
    let mut loggers = state.loggers.lock().map_err(|e| e.to_string())?;
    let logger = loggers.get_mut(&logger_id).ok_or("logger not found")?;
    logger.level = level;
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn log_flush(
    state: tauri::State<'_, std::sync::Arc<LoggerStore>>,
    logger_id: String,
) -> Result<(), String> {
    let loggers = state.loggers.lock().map_err(|e| e.to_string())?;
    let logger = loggers.get(&logger_id).ok_or("logger not found")?;

    if logger.filepath.exists() {
        let file = File::open(&logger.filepath)
            .map_err(|e| format!("Failed to open log file for flushing: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to flush log file: {e}"))?;
    }

    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn log_drop(
    state: tauri::State<'_, std::sync::Arc<LoggerStore>>,
    logger_id: String,
) -> Result<(), String> {
    let mut loggers = state.loggers.lock().map_err(|e| e.to_string())?;
    loggers.remove(&logger_id);
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[allow(dead_code)]
#[tauri::command]
pub fn log_get_size(
    state: tauri::State<'_, std::sync::Arc<LoggerStore>>,
    logger_id: String,
) -> Result<u64, String> {
    let loggers = state.loggers.lock().map_err(|e| e.to_string())?;
    let logger = loggers.get(&logger_id).ok_or("logger not found")?;

    if logger.filepath.exists() {
        let metadata = fs::metadata(&logger.filepath)
            .map_err(|e| format!("Failed to get log file size: {e}"))?;
        Ok(metadata.len())
    } else {
        Ok(0)
    }
}

#[allow(clippy::needless_pass_by_value)]
#[allow(dead_code)]
#[tauri::command]
pub fn log_clear(
    state: tauri::State<'_, std::sync::Arc<LoggerStore>>,
    logger_id: String,
) -> Result<(), String> {
    let loggers = state.loggers.lock().map_err(|e| e.to_string())?;
    let logger = loggers.get(&logger_id).ok_or("logger not found")?;

    if logger.filepath.exists() {
        fs::write(&logger.filepath, "").map_err(|e| format!("Failed to clear log file: {e}"))?;
    }

    Ok(())
}

#[cfg(test)]
mod runtime_error_tests {
    use super::runtime_error_report;

    #[test]
    fn accepts_only_known_runtime_error_fields() {
        assert!(runtime_error_report("file.write", "permission").is_ok());
        assert!(runtime_error_report("file.write\n[SideXError]", "unknown").is_err());
        assert!(runtime_error_report("window.error", "private text").is_err());
    }
}
