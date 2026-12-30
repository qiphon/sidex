use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sidex_lsp::oxlint::OxlintSession;
use sidex_lsp::{LspClient, ServerConfig, ServerRegistry};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex;

pub struct LspState {
    registry: ServerRegistry,
    clients: Mutex<HashMap<u32, Arc<LspClient>>>,
    next_id: Mutex<u32>,
    oxlint: std::sync::Mutex<HashMap<(String, String), OxlintSession>>,
}

impl LspState {
    pub fn new() -> Self {
        Self {
            registry: ServerRegistry::new(),
            clients: Mutex::new(HashMap::new()),
            next_id: Mutex::new(1),
            oxlint: std::sync::Mutex::default(),
        }
    }

    pub fn close_window(self: &Arc<Self>, label: String) {
        let state = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Ok(mut sessions) = state.oxlint.lock() {
                sessions.retain(|(window, _), _| window != &label);
            }
        });
    }
}

fn oxc_cli(app: &AppHandle, tool: &str) -> Result<std::path::PathBuf, String> {
    let cli = super::extension_platform::desktop_runtime_dir(app)
        .map(|dir| dir.join(tool).join("dist/cli.js"))
        .filter(|path| path.is_file());
    #[cfg(debug_assertions)]
    let cli = cli.or_else(|| {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../node_modules")
            .join(tool)
            .join("dist/cli.js");
        path.is_file().then_some(path)
    });
    cli.ok_or_else(|| format!("Bundled {tool} CLI is unavailable"))
}

fn start_oxlint(app: &AppHandle, root_uri: &str) -> Result<OxlintSession, String> {
    let bun = super::extension_platform::resolve_extension_runtime(app)?;
    OxlintSession::start(&bun.path, &oxc_cli(app, "oxlint")?, root_uri)
}

#[tauri::command]
pub async fn oxfmt_format(
    app: AppHandle,
    root: std::path::PathBuf,
    file: std::path::PathBuf,
    text: String,
    config_path: Option<String>,
    disable_nested_config: bool,
) -> Result<sidex_lsp::oxfmt::FormattedDocument, sidex_lsp::oxfmt::FormatError> {
    let bun = super::extension_platform::resolve_extension_runtime(&app)?;
    sidex_lsp::oxfmt::format_document(
        &bun.path,
        &oxc_cli(&app, "oxfmt")?,
        &root,
        &file,
        &text,
        config_path.as_deref(),
        disable_nested_config,
    )
    .await
}

#[tauri::command]
pub async fn oxlint_diagnostics(
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: State<'_, Arc<LspState>>,
    root_uri: String,
    uri: String,
    language_id: String,
    text: String,
) -> Result<Vec<Value>, String> {
    let state = state.inner().clone();
    let key = (window.label().to_owned(), root_uri);
    tauri::async_runtime::spawn_blocking(move || {
        let mut sessions = state.oxlint.lock().map_err(|e| e.to_string())?;
        let session = match sessions.entry(key.clone()) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(start_oxlint(&app, &key.1)?)
            }
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
        };
        let result = session.lint(&uri, &language_id, &text);
        if result.is_err() {
            sessions.remove(&key);
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn oxlint_quick_fixes(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<LspState>>,
    root_uri: String,
    uri: String,
    range: Value,
) -> Result<Vec<Value>, String> {
    let state = state.inner().clone();
    let key = (window.label().to_owned(), root_uri);
    tauri::async_runtime::spawn_blocking(move || {
        let mut sessions = state.oxlint.lock().map_err(|e| e.to_string())?;
        match sessions.get_mut(&key) {
            Some(session) => session.quick_fixes(&uri, &range),
            None => Ok(Vec::new()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn oxlint_close(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<LspState>>,
    root_uri: String,
    uri: Option<String>,
) -> Result<(), String> {
    let state = state.inner().clone();
    let key = (window.label().to_owned(), root_uri);
    tauri::async_runtime::spawn_blocking(move || {
        let mut sessions = state.oxlint.lock().map_err(|e| e.to_string())?;
        if let (Some(session), Some(uri)) = (sessions.get_mut(&key), uri) {
            if session.close(&uri).is_ok() && !session.is_empty() {
                return Ok(());
            }
        }
        sessions.remove(&key);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Clone, Serialize)]
pub struct LspServerInfo {
    pub name: String,
    pub languages: Vec<String>,
    pub command: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspNotificationEvent {
    pub server_id: u32,
    pub method: String,
    pub params: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspStartResult {
    pub server_id: u32,
    pub capabilities: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspStartArgs {
    pub language_id: Option<String>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub root_uri: String,
}

#[allow(clippy::unnecessary_wraps, clippy::needless_pass_by_value)]
#[tauri::command]
pub fn lsp_get_server_registry(
    state: State<'_, Arc<LspState>>,
) -> Result<Vec<LspServerInfo>, String> {
    let reg = &state.registry;
    let mut seen = HashMap::<String, usize>::new();
    let mut servers: Vec<LspServerInfo> = Vec::new();

    let mut langs: Vec<String> = reg.language_ids().map(String::from).collect();
    langs.sort();

    for lang in langs {
        let Some(cfg) = reg.get(&lang) else { continue };
        if let Some(&idx) = seen.get(&cfg.command) {
            servers[idx].languages.push(lang);
        } else {
            seen.insert(cfg.command.clone(), servers.len());
            servers.push(LspServerInfo {
                name: cfg.command.clone(),
                languages: vec![lang],
                command: cfg.command.clone(),
                args: cfg.args.clone(),
            });
        }
    }
    Ok(servers)
}

#[allow(clippy::unnecessary_wraps, clippy::needless_pass_by_value)]
#[tauri::command]
pub fn lsp_get_supported_languages(state: State<'_, Arc<LspState>>) -> Result<Vec<String>, String> {
    let mut langs: Vec<String> = state.registry.language_ids().map(String::from).collect();
    langs.sort();
    Ok(langs)
}

#[tauri::command]
pub async fn lsp_start_server(
    app: AppHandle,
    state: State<'_, Arc<LspState>>,
    args: LspStartArgs,
) -> Result<LspStartResult, String> {
    let (command, server_args): (String, Vec<String>) = if let Some(cmd) = args.command {
        (cmd, args.args.unwrap_or_default())
    } else if let Some(lang) = args.language_id.as_deref() {
        let cfg: &ServerConfig = state
            .registry
            .get(lang)
            .ok_or_else(|| format!("no language server registered for '{lang}'"))?;
        (cfg.command.clone(), cfg.args.clone())
    } else {
        return Err("either command or languageId must be provided".into());
    };

    let arg_refs: Vec<&str> = server_args.iter().map(String::as_str).collect();
    let mut client = LspClient::start(&command, &arg_refs, &args.root_uri)
        .await
        .map_err(|e| e.to_string())?;

    let id = {
        let mut next = state.next_id.lock().await;
        let id = *next;
        *next += 1;
        id
    };

    let app_for_notifications = app.clone();
    client.on_notification(move |method, params| {
        let _ = app_for_notifications.emit(
            "lsp-notification",
            LspNotificationEvent {
                server_id: id,
                method,
                params,
            },
        );
    });

    let capabilities = client
        .server_capabilities()
        .and_then(|caps| serde_json::to_value(caps.raw()).ok())
        .unwrap_or(Value::Null);

    state.clients.lock().await.insert(id, Arc::new(client));

    Ok(LspStartResult {
        server_id: id,
        capabilities,
    })
}

#[tauri::command]
pub async fn lsp_send_request(
    state: State<'_, Arc<LspState>>,
    server_id: u32,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let client = {
        let clients = state.clients.lock().await;
        clients
            .get(&server_id)
            .cloned()
            .ok_or_else(|| format!("LSP server {server_id} not found"))?
    };

    client
        .raw_request(&method, params)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn lsp_stop_server(
    state: State<'_, Arc<LspState>>,
    server_id: u32,
) -> Result<(), String> {
    let client = {
        let mut clients = state.clients.lock().await;
        clients
            .remove(&server_id)
            .ok_or_else(|| format!("LSP server {server_id} not found"))?
    };

    if let Some(mut client) = Arc::into_inner(client) {
        client.shutdown().await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn lsp_list_servers(state: State<'_, Arc<LspState>>) -> Result<Vec<u32>, String> {
    Ok(state.clients.lock().await.keys().copied().collect())
}
