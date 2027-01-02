use crate::commands::extension_platform::{
    global_storage_dir, resolve_builtin_extensions_dir, resolve_server_script, user_extensions_dir,
    ExtensionKind, ExtensionManifest, NodeRuntimeInfo, ResolvedNode,
};
use serde::{Deserialize, Serialize};
use sidex_extensions::registry::{ProfileExtension, ProfileHost, ProfileHosts};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Strip the Windows `\\?\` prefix; Node's CJS resolver chokes on UNC paths.
fn normalize_for_node(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        dunce::simplified(&path).to_path_buf()
    }
    #[cfg(not(windows))]
    {
        path
    }
}

struct ExtHostSession {
    child: Child,
    reply_pipe: Option<Arc<Mutex<std::process::ChildStdin>>>,
    port: u16,
    session_id: String,
    started_at: Instant,
    restart_count: u32,
    extension_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionPlatformRuntimeState {
    pub running: bool,
    pub port: Option<u16>,
    pub session_id: Option<String>,
    pub uptime_secs: Option<u64>,
    pub restart_count: u32,
    pub extension_count: usize,
    pub total_crashes: u32,
}

pub type DesktopHost = Arc<ProfileHost<ExtensionPlatformSupervisor>>;

#[derive(Default)]
pub struct ExtensionHostPool(Mutex<ProfileHosts<ExtensionPlatformSupervisor>>);

impl ExtensionHostPool {
    pub fn bind(&self, label: &str, catalog: Vec<ProfileExtension>) -> Result<DesktopHost, String> {
        let mut windows = self.0.lock().map_err(|e| e.to_string())?;
        // Release the last reference to a superseded worker outside the map lock.
        let previous = windows.get(label);
        let host = windows.bind(label, catalog, ExtensionPlatformSupervisor::new);
        drop(windows);
        drop(previous);
        Ok(host)
    }

    pub fn get(&self, label: &str) -> Result<Option<DesktopHost>, String> {
        Ok(self.0.lock().map_err(|e| e.to_string())?.get(label))
    }

    pub fn labels(&self, host: &DesktopHost) -> Result<Vec<String>, String> {
        Ok(self.0.lock().map_err(|e| e.to_string())?.labels(host))
    }

    pub fn close_window(&self, label: &str) {
        if let Ok(mut windows) = self.0.lock() {
            if let Some(host) = windows.remove(label) {
                // Window destruction runs on the UI thread. Graceful shutdown may wait.
                tauri::async_runtime::spawn_blocking(move || drop(host));
            }
        }
    }

    pub fn stop(&self) {
        if let Ok(mut windows) = self.0.lock() {
            let hosts = std::mem::take(&mut *windows);
            drop(windows);
            drop(hosts);
        }
    }
}

impl Drop for ExtensionPlatformSupervisor {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

/// The extension platform supervisor. Owns the session registry and all
/// lifecycle operations: spawn, stop, restart, crash tracking.
pub struct ExtensionPlatformSupervisor {
    inner: Mutex<SupervisorState>,
    pub(crate) bootstrap_result: tokio::sync::Mutex<Option<(Instant, serde_json::Value)>>,
}

struct SupervisorState {
    session: Option<ExtHostSession>,
    total_crashes: u32,
}

impl ExtensionPlatformSupervisor {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(SupervisorState {
                session: None,
                total_crashes: 0,
            }),
            bootstrap_result: tokio::sync::Mutex::new(None),
        }
    }

    pub fn ensure_started(
        &self,
        app: &AppHandle,
        runtime: &ResolvedNode,
        init_data_json: &str,
        extension_search_paths: &[String],
    ) -> Result<u16, String> {
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        if let Some(ref mut session) = guard.session {
            if session.child.try_wait().ok().flatten().is_none() {
                return Ok(session.port);
            }
            guard.total_crashes += 1;
            guard.session = None;
        }
        let started = spawn_host_process(app, runtime, init_data_json, extension_search_paths)?;
        let port = started.port;
        guard.session = Some(ExtHostSession {
            child: started.child,
            reply_pipe: started.reply_pipe,
            port: started.port,
            session_id: started.session_id,
            started_at: Instant::now(),
            restart_count: 1,
            extension_count: started.extension_count,
        });
        Ok(port)
    }

    pub fn stop(&self) -> Result<(), String> {
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        if let Some(mut session) = guard.session.take() {
            kill_session(&mut session);
            log::info!("[ext-host] stopped");
        }
        Ok(())
    }

    pub fn restart(
        &self,
        app: &AppHandle,
        runtime: &ResolvedNode,
        init_data_json: &str,
        extension_search_paths: &[String],
    ) -> Result<u16, String> {
        self.stop()?;
        self.ensure_started(app, runtime, init_data_json, extension_search_paths)
    }

    pub fn snapshot(&self) -> Result<ExtensionPlatformRuntimeState, String> {
        let guard = self.inner.lock().map_err(|e| e.to_string())?;
        match &guard.session {
            Some(s) => Ok(ExtensionPlatformRuntimeState {
                running: true,
                port: Some(s.port),
                session_id: Some(s.session_id.clone()),
                uptime_secs: Some(s.started_at.elapsed().as_secs()),
                restart_count: s.restart_count,
                extension_count: s.extension_count,
                total_crashes: guard.total_crashes,
            }),
            None => Ok(ExtensionPlatformRuntimeState {
                running: false,
                port: None,
                session_id: None,
                uptime_secs: None,
                restart_count: 0,
                extension_count: 0,
                total_crashes: guard.total_crashes,
            }),
        }
    }
}

#[allow(dead_code)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionTransportInfo {
    pub kind: String,
    pub endpoint: String,
}

#[allow(dead_code)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionPathsInfo {
    pub server_script: String,
    pub builtin_extensions_dir: String,
    pub user_extensions_dir: String,
    pub global_storage_dir: String,
}

#[allow(dead_code)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionPlatformBootstrap {
    pub transport: ExtensionTransportInfo,
    pub runtime: NodeRuntimeInfo,
    pub paths: ExtensionPathsInfo,
    pub session_kind: String,
    pub extensions: Vec<ExtensionManifestSummary>,
    pub init_data_json: String,
}

#[allow(dead_code)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionPlatformStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub session_id: Option<String>,
    pub uptime_secs: Option<u64>,
    pub extension_count: Option<usize>,
    pub restart_count: Option<u32>,
    pub total_crashes: u32,
}

#[allow(dead_code)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionManifestSummary {
    pub id: String,
    pub name: String,
    pub version: String,
    pub kind: String,
    pub activation_events: Vec<String>,
    pub main: Option<String>,
    pub browser: Option<String>,
    pub wasm_binary: Option<String>,
    pub contributes: Vec<String>,
    pub location: String,
}

#[derive(Deserialize)]
struct PortMessage {
    port: u16,
    #[serde(default, rename = "extensionCount")]
    extension_count: usize,
}

struct StartedSession {
    port: u16,
    extension_count: usize,
    session_id: String,
    child: Child,
    reply_pipe: Option<Arc<Mutex<std::process::ChildStdin>>>,
}

#[allow(clippy::too_many_lines)]
fn spawn_host_process(
    app: &AppHandle,
    runtime: &ResolvedNode,
    init_data_json: &str,
    search_paths: &[String],
) -> Result<StartedSession, String> {
    let started = Instant::now();
    let server_js = normalize_for_node(resolve_server_script(app)?);

    if !server_js.is_file() {
        log::warn!(target: "sidex_navigation", "[ExtPlatform] JS host script missing");
        return Err(format!(
            "extension host script not found at {}",
            server_js.display()
        ));
    }

    let user_ext_dir = user_extensions_dir();
    let builtin_ext_dir = resolve_builtin_extensions_dir(app);
    let global_store_dir = global_storage_dir();
    let session_id = uuid::Uuid::new_v4().to_string();

    log::info!("extensions directory: {}", user_ext_dir.display());
    log::info!(
        "builtin extensions directory: {}",
        builtin_ext_dir.display()
    );
    log::info!("extension runtime: {} ({})", runtime.path, runtime.source);
    let search_paths_json = serde_json::to_string(search_paths)
        .map_err(|e| format!("failed to encode search paths: {e}"))?;

    let init_data_file = std::env::temp_dir().join(format!("sidex-init-{}.json", &session_id));
    std::fs::write(&init_data_file, init_data_json)
        .map_err(|e| format!("failed to write init data file: {e}"))?;

    let mut child_cmd = Command::new(&runtime.path);
    child_cmd
        .args(runtime.kind.extension_host_args())
        .arg(&server_js)
        .env("SIDEX_EXTENSIONS_DIR", &user_ext_dir)
        .env("SIDEX_BUILTIN_EXTENSIONS_DIR", &builtin_ext_dir)
        .env("SIDEX_GLOBAL_STORAGE_DIR", &global_store_dir)
        .env("SIDEX_USER_DATA_DIR", crate::commands::extension_platform::user_data_dir())
        .env("SIDEX_EXTENSION_SEARCH_PATHS", &search_paths_json)
        .env("SIDEX_INIT_DATA_FILE", &init_data_file)
        .env("SIDEX_SESSION_ID", &session_id)
        .env("SIDEX_SECRET_PIPE", "1")
        .env("NODE_ENV", "production")
        .env("DO_NOT_TRACK", "1")
        .env("OTEL_SDK_DISABLED", "true")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        child_cmd.creation_flags(0x0800_0000);
    }

    let mut child = child_cmd
        .spawn()
        .map_err(|e| {
            log::warn!(target: "sidex_navigation", "[ExtPlatform] JS host process spawn failed kind={:?}", e.kind());
            format!("failed to spawn extension host: {e}")
        })?;
    log::info!(target: "sidex_navigation", "[ExtPlatform] JS host process spawned; waiting for port elapsed_ms={}", started.elapsed().as_millis());

    let stdout = child
        .stdout
        .take()
        .ok_or("failed to capture extension host stdout")?;

    let stderr_buf: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    if let Some(stderr) = child.stderr.take() {
        let buf = Arc::clone(&stderr_buf);
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                if !crate::startup::forward_child_event(&line) {
                    log::debug!("[ext-host stderr] {line}");
                }
                if let Ok(mut guard) = buf.lock() {
                    if guard.len() < 200 {
                        guard.push(line);
                    }
                }
            }
        });
    }

    let recent_stderr = || -> String {
        thread::sleep(Duration::from_millis(150));
        match stderr_buf.lock() {
            Ok(guard) if !guard.is_empty() => format!(" stderr: {}", guard.join(" | ")),
            _ => String::new(),
        }
    };

    // Keep keyring traffic on the anonymous parent pipes. The websocket and
    // the worker log stream never see secret requests or their replies.
    let reply_pipe = Arc::new(Mutex::new(child.stdin.take().ok_or("missing supervisor stdin")?));
    let replies = Arc::downgrade(&reply_pipe);
    let vault = app.try_state::<Arc<super::secrets::SecretsStore>>()
        .map(|state| Arc::clone(state.inner()));
    let (port_tx, port_rx) = std::sync::mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let result = match reader.read_line(&mut line) {
            Ok(0) => Err("extension host exited before sending port message".to_string()),
            Ok(_) => serde_json::from_str::<PortMessage>(line.trim())
                .map(|msg| (msg.port, msg.extension_count))
                .map_err(|error| format!("bad port message: {error}")),
            Err(error) => Err(format!("failed to read extension host port: {error}")),
        };
        let _ = port_tx.send(result);
        for line in reader.lines().map_while(Result::ok) {
            let Ok(request) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            let Some(id) = request["id"].as_str() else { continue };
            let response = vault.as_ref().map_or_else(
                || serde_json::json!({ "id": id, "ok": false }),
                |store| store.inner.extension_request(&request),
            );
            let Some(pipe) = replies.upgrade() else { break };
            let Ok(mut input) = pipe.lock() else { break };
            if writeln!(input, "{response}").is_err() { break; }
        }
    });
    let port = match port_rx.recv_timeout(Duration::from_secs(15)) {
        Ok(result) => result,
        Err(error) => Err(format!("extension host port wait failed: {error}")),
    };
    let (port, extension_count) = match port {
        Ok(port) => port,
        Err(error) => {
            log::warn!(target: "sidex_navigation", "[ExtPlatform] JS host did not report a valid port");
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&init_data_file);
            return Err(format!("{error}{}", recent_stderr()));
        }
    };

    log::info!(target: "sidex_navigation", "[ExtPlatform] JS host listening port={port} elapsed_ms={}", started.elapsed().as_millis());

    Ok(StartedSession {
        port,
        extension_count,
        session_id,
        child,
        reply_pipe: Some(reply_pipe),
    })
}

#[allow(dead_code)]
fn build_manifest_summaries(manifests: &[ExtensionManifest]) -> Vec<ExtensionManifestSummary> {
    manifests
        .iter()
        .map(|m| ExtensionManifestSummary {
            id: m.id.clone(),
            name: m.display_name.clone(),
            version: m.version.clone(),
            kind: match m.kind {
                ExtensionKind::Node => "node".to_string(),
                ExtensionKind::Wasm => "wasm".to_string(),
            },
            activation_events: m.activation_events.clone(),
            main: m.main.clone(),
            browser: m.browser.clone(),
            wasm_binary: m.wasm_binary.clone(),
            contributes: m.contributes_keys.clone(),
            location: m.path.clone(),
        })
        .collect()
}

#[allow(dead_code)]
fn kill_session(session: &mut ExtHostSession) {
    // Closing the supervisor's stdin requests graceful shutdown on every OS;
    // Windows signals are forceful and cannot promise plugin deactivation.
    drop(session.reply_pipe.take());
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        match session.child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
            _ => { let _ = session.child.kill(); let _ = session.child.wait(); break; }
        }
    }
    log::info!(
        "extension host stopped (session={}, uptime={}s)",
        session.session_id,
        session.started_at.elapsed().as_secs()
    );
}
