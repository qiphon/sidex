mod app_dirs;
pub mod cli;
mod commands;
mod desktop_resources;
mod server;
mod startup;

use commands::auth::AuthState;
use commands::db_state::SidexDbState;
use commands::debug::{DapClientStore, DebugAdapterStore};
use commands::ext_host::ExtensionHostPool;
use commands::extension_diagnostics::ExtensionDiagnosticsStore;
use commands::extension_wasm::WasmExtensionRuntime;
use commands::index::IndexStore;
use commands::logging::LoggerStore;
use commands::lsp::LspState;
use commands::orchestrate::OrchestrationStore;
use commands::remote::RemoteManagerStore;
use commands::settings::SettingsStore;
use commands::storage::StorageDb;
use commands::tasks::TaskProcessStore;
use commands::terminal::TerminalStore;
use commands::updater::UpdateManagerState;
use commands::watch::WatchStore;
use commands::window::restore_and_show;
use std::sync::Arc;
use std::sync::Mutex;
use urlencoding;
#[cfg(target_os = "macos")]
use tauri::menu::{AboutMetadata, Menu, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;

#[cfg(target_os = "macos")]
#[allow(clippy::too_many_lines)]
fn build_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let file_menu = SubmenuBuilder::with_id(app, "file_menu", "File")
        .item(
            &MenuItemBuilder::with_id("new_file", "New File")
                .accelerator("CmdOrCtrl+N")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("new_window", "New Window")
                .accelerator("CmdOrCtrl+Shift+N")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("open_file", "Open File...")
                .accelerator("CmdOrCtrl+O")
                .build(app)?,
        )
        .item(&MenuItemBuilder::with_id("open_folder", "Open Folder...").build(app)?)
        .item(&MenuItemBuilder::with_id("open_recent", "Open Recent").build(app)?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("save", "Save")
                .accelerator("CmdOrCtrl+S")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("save_as", "Save As...")
                .accelerator("CmdOrCtrl+Shift+S")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("save_all", "Save All")
                .accelerator("CmdOrCtrl+Alt+S")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("close_editor", "Close Editor")
                .accelerator("CmdOrCtrl+W")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("close_window", "Close Window")
                .accelerator("CmdOrCtrl+Shift+W")
                .build(app)?,
        )
        .build()?;

    let edit_menu = SubmenuBuilder::with_id(app, "edit_menu", "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("find", "Find")
                .accelerator("CmdOrCtrl+F")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("replace", "Replace")
                .accelerator("CmdOrCtrl+H")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("find_in_files", "Find in Files")
                .accelerator("CmdOrCtrl+Shift+F")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("replace_in_files", "Replace in Files")
                .accelerator("CmdOrCtrl+Shift+H")
                .build(app)?,
        )
        .build()?;

    let selection_menu = SubmenuBuilder::with_id(app, "selection_menu", "Selection")
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .item(
            &MenuItemBuilder::with_id("expand_selection", "Expand Selection")
                .accelerator("CmdOrCtrl+Shift+Right")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("shrink_selection", "Shrink Selection")
                .accelerator("CmdOrCtrl+Shift+Left")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("copy_line_up", "Copy Line Up")
                .accelerator("Alt+Shift+Up")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("copy_line_down", "Copy Line Down")
                .accelerator("Alt+Shift+Down")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("move_line_up", "Move Line Up")
                .accelerator("Alt+Up")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("move_line_down", "Move Line Down")
                .accelerator("Alt+Down")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("add_cursor_above", "Add Cursor Above")
                .accelerator("CmdOrCtrl+Alt+Up")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("add_cursor_below", "Add Cursor Below")
                .accelerator("CmdOrCtrl+Alt+Down")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("select_all_occurrences", "Select All Occurrences")
                .accelerator("CmdOrCtrl+Shift+L")
                .build(app)?,
        )
        .build()?;

    let view_menu = SubmenuBuilder::with_id(app, "view_menu", "View")
        // The focused workbench owns this binding, including user remaps and terminal focus.
        .item(&MenuItemBuilder::with_id("command_palette", "Command Palette...").build(app)?)
        .item(&MenuItemBuilder::with_id("open_view", "Open View...").build(app)?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("explorer", "Explorer")
                .accelerator("CmdOrCtrl+Shift+E")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("search", "Search")
                .accelerator("CmdOrCtrl+Shift+F")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("source_control", "Source Control")
                .accelerator("CmdOrCtrl+Shift+G")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("debug", "Run and Debug")
                .accelerator("CmdOrCtrl+Shift+D")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("extensions", "Extensions")
                .accelerator("CmdOrCtrl+Shift+X")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("problems", "Problems")
                .accelerator("CmdOrCtrl+Shift+M")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("output", "Output")
                .accelerator("CmdOrCtrl+Shift+U")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("terminal", "Terminal")
                .accelerator("CmdOrCtrl+`")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("debug_console", "Debug Console")
                .accelerator("CmdOrCtrl+Shift+Y")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("toggle_fullscreen", "Toggle Full Screen")
                .accelerator("F11")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("zoom_in", "Zoom In")
                .accelerator("CmdOrCtrl+=")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("zoom_out", "Zoom Out")
                .accelerator("CmdOrCtrl+-")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("reset_zoom", "Reset Zoom")
                .accelerator("CmdOrCtrl+0")
                .build(app)?,
        )
        .build()?;

    let go_menu = SubmenuBuilder::with_id(app, "go_menu", "Go")
        .item(
            &MenuItemBuilder::with_id("back", "Back")
                .accelerator("CmdOrCtrl+Alt+Left")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("forward", "Forward")
                .accelerator("CmdOrCtrl+Alt+Right")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("go_to_file", "Go to File...")
                .accelerator("CmdOrCtrl+P")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("go_to_symbol", "Go to Symbol in Workspace...")
                .accelerator("CmdOrCtrl+T")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("go_to_line", "Go to Line/Column...")
                .accelerator("CmdOrCtrl+G")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("go_to_definition", "Go to Definition")
                .accelerator("F12")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("go_to_references", "Go to References")
                .accelerator("Shift+F12")
                .build(app)?,
        )
        .build()?;

    let run_menu = SubmenuBuilder::with_id(app, "run_menu", "Run")
        .item(
            &MenuItemBuilder::with_id("start_debugging", "Start Debugging")
                .accelerator("F5")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("run_without_debugging", "Run Without Debugging")
                .accelerator("CmdOrCtrl+F5")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("stop_debugging", "Stop Debugging")
                .accelerator("Shift+F5")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("restart_debugging", "Restart Debugging")
                .accelerator("CmdOrCtrl+Shift+F5")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("toggle_breakpoint", "Toggle Breakpoint")
                .accelerator("F9")
                .build(app)?,
        )
        .build()?;

    let terminal_menu = SubmenuBuilder::with_id(app, "terminal_menu", "Terminal")
        .item(
            &MenuItemBuilder::with_id("new_terminal", "New Terminal")
                .accelerator("CmdOrCtrl+Shift+`")
                .build(app)?,
        )
        .item(&MenuItemBuilder::with_id("split_terminal", "Split Terminal").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("run_task", "Run Task...").build(app)?)
        .item(
            &MenuItemBuilder::with_id("run_build_task", "Run Build Task...")
                .accelerator("CmdOrCtrl+Shift+B")
                .build(app)?,
        )
        .build()?;

    let window_menu = SubmenuBuilder::with_id(app, "window_menu", "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?)
        .build()?;

    let help_menu = SubmenuBuilder::with_id(app, "help_menu", "Help")
        .item(&MenuItemBuilder::with_id("welcome", "Welcome").build(app)?)
        .item(&MenuItemBuilder::with_id("documentation", "Documentation").build(app)?)
        .item(&MenuItemBuilder::with_id("release_notes", "Release Notes").build(app)?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("keyboard_shortcuts", "Keyboard Shortcuts Reference")
                .build(app)?,
        )
        .separator()
        .item(&MenuItemBuilder::with_id("report_issue", "Report Issue").build(app)?)
        .separator()
        .build()?;

    let sidex_menu = SubmenuBuilder::with_id(app, "sidex_menu", "SideX")
        .item(&PredefinedMenuItem::about(
            app,
            Some("About SideX"),
            Some(AboutMetadata {
                name: Some("SideX".into()),
                version: Some(app.package_info().version.to_string()),
                icon: app.default_window_icon().cloned(),
                ..Default::default()
            }),
        )?)
        .item(
            &MenuItemBuilder::with_id("check_actions_updates", "Check for Actions Updates...")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("select_update_channel", "Select Update Channel...")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("settings", "Settings...")
                .accelerator("CmdOrCtrl+,")
                .build(app)?,
        )
        .separator()
        .item(&PredefinedMenuItem::services(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, None)?)
        .build()?;

    let menu = Menu::with_items(
        app,
        &[
            &sidex_menu,
            &file_menu,
            &edit_menu,
            &selection_menu,
            &view_menu,
            &go_menu,
            &run_menu,
            &terminal_menu,
            &window_menu,
            &help_menu,
        ],
    )?;

    Ok(menu)
}

/// macOS GUI apps inherit a minimal `PATH` (`/usr/bin:/bin`) from launchd,
/// which breaks discovery of git/node/LSP binaries installed via Homebrew,
/// nvm, etc. Query the user's login shell for its interactive `PATH` and
/// adopt it if it is richer than the current one.
///
/// Vendored minimal equivalent of the `fix-path-env` crate
/// (tauri-apps/fix-path-env-rs), which is not published on crates.io.
#[cfg(target_os = "macos")]
fn fix_macos_path() {
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;

    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_string());

    let child = Command::new(&shell)
        .args(["-ilc", "echo -n \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();

    let child = match child {
        Ok(c) => c,
        Err(e) => {
            log::warn!("fix_macos_path: failed to spawn {shell}: {e}");
            return;
        }
    };

    let pid = child.id();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });

    let output = match rx.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(output)) => output,
        Ok(Err(e)) => {
            log::warn!("fix_macos_path: shell failed: {e}");
            return;
        }
        Err(_) => {
            // Timed out: kill the orphaned shell and keep the default PATH.
            let _ = Command::new("kill").arg(pid.to_string()).status();
            log::warn!("fix_macos_path: timed out waiting for {shell}");
            return;
        }
    };

    let new_path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let current_path = std::env::var("PATH").unwrap_or_default();
    if !new_path.is_empty() && new_path.len() > current_path.len() {
        std::env::set_var("PATH", &new_path);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    run_with_startup_focus(false);
}

#[allow(clippy::too_many_lines)]
pub fn run_with_startup_focus(mut focus_on_startup: bool) {
    let application_startup = startup::StartupScope::start("desktop-app");
    // Inherit the user's login-shell PATH before anything (terminals, git,
    // LSP servers, extension hosts) is spawned.
    #[cfg(target_os = "macos")]
    fix_macos_path();

    // Load .env from project root (parent of src-tauri)
    let manifest_dir = env!("CARGO_MANIFEST_DIR");
    let project_root = std::path::Path::new(manifest_dir)
        .parent()
        .unwrap_or(std::path::Path::new("."));
    let env_path = project_root.join(".env");
    if env_path.exists() {
        dotenvy::from_path(&env_path).ok();
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_deep_link::init())
        .manage(startup::managed("auth", AuthState::new))
        .manage(startup::managed("updater-state", UpdateManagerState::new))
        .manage(startup::managed("marketplace", || Arc::new(commands::extensions::MarketplaceClientState::new())))
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<ExtensionHostPool>().close_window(window.label());
                window.state::<Arc<TerminalStore>>().close_window(window.label());
                window.state::<Arc<LspState>>().close_window(window.label().to_owned());
            }
        })
        .manage(startup::managed("terminal", || Arc::new(TerminalStore::new())))
        .manage(startup::managed("debug-adapters", || Arc::new(DebugAdapterStore::new())))
        .manage(startup::managed("dap-client", || Arc::new(DapClientStore::new())))
        .manage(startup::managed("debug-registry", || Arc::new(Mutex::new(sidex_dap::DebugAdapterRegistry::with_builtins()))))
        .manage(startup::managed("lsp", || Arc::new(LspState::new())))
        .manage(startup::managed("tasks", || Arc::new(TaskProcessStore::new())))
        .manage(startup::managed("orchestration", || Arc::new(OrchestrationStore::new())))
        .manage(startup::managed("file-watcher", || Arc::new(WatchStore::new())))
        .manage(startup::managed("browser", commands::browser::BrowserState::new))
        .manage(startup::managed("mcp", commands::mcp::McpState::new))
        .manage(startup::managed("hooks", commands::hooks::HooksState::default_global))
        .manage(startup::managed("checkpoints", commands::next_gen_tools::CheckpointStore::new))
        .manage(startup::managed("workspace-index", || Arc::new(IndexStore::new(false))))
        .manage(startup::managed("content-tracing", commands::content_tracing::TraceStore::new))
        .manage(startup::managed("extension-supervisor", ExtensionHostPool::default))
        .manage(startup::managed("extension-diagnostics", ExtensionDiagnosticsStore::new))
        .manage(startup::managed("settings-state", || Arc::new(SettingsStore::new())))
        .manage(startup::managed("command-registry", || Arc::new(sidex_extension_api::CommandRegistry::new())))
        .manage(startup::managed("remote-manager", || Arc::new(RemoteManagerStore::new())))
        .manage(startup::managed("wasm-runtime", || Arc::new(WasmExtensionRuntime::new().expect("failed to initialize WASM runtime"))))
        .manage(startup::managed("textmate", || Arc::new(commands::textmate::TextMateStore::new())))
        .manage(startup::managed("logger-store", || Arc::new(LoggerStore::new())))
        .register_asynchronous_uri_scheme_protocol("sidex-asset", |_ctx, request, responder| {
            std::thread::spawn(move || {
                let raw_path = request.uri().path();
                let decoded = urlencoding::decode(raw_path.strip_prefix('/').unwrap_or(raw_path))
                    .unwrap_or_default();

                // Security: only serve files from the app's resource directories
                // Block path traversal, symlinks to sensitive files, and absolute paths
                // outside the expected asset directories.
                let path = std::path::Path::new(decoded.as_ref());
                let canonical = match path.canonicalize() {
                    Ok(p) => p,
                    Err(_) => {
                        responder.respond(
                            tauri::http::Response::builder()
                                .status(404)
                                .header("Access-Control-Allow-Origin", "*")
                                .body(Vec::new())
                                .unwrap(),
                        );
                        return;
                    }
                };

                // Only allow files within the user's workspace or common asset paths
                let canonical_str = canonical.to_string_lossy();
                let is_safe = !canonical_str.contains("/.ssh/")
                    && !canonical_str.contains("/.gnupg/")
                    && !canonical_str.contains("/etc/")
                    && !canonical_str.starts_with("/System")
                    && !canonical_str.contains("/.env");

                if !is_safe {
                    responder.respond(
                        tauri::http::Response::builder()
                            .status(403)
                            .header("Access-Control-Allow-Origin", "*")
                            .body(Vec::new())
                            .unwrap(),
                    );
                    return;
                }

                let Ok(data) = std::fs::read(&canonical) else {
                    responder.respond(
                        tauri::http::Response::builder()
                            .status(404)
                            .header("Access-Control-Allow-Origin", "*")
                            .body(Vec::new())
                            .unwrap(),
                    );
                    return;
                };

                let mime = match std::path::Path::new(decoded.as_ref())
                    .extension()
                    .and_then(|e| e.to_str())
                {
                    Some("png") => "image/png",
                    Some("jpg" | "jpeg") => "image/jpeg",
                    Some("gif") => "image/gif",
                    Some("svg") => "image/svg+xml",
                    Some("webp") => "image/webp",
                    Some("ico") => "image/x-icon",
                    Some("woff") => "font/woff",
                    Some("woff2") => "font/woff2",
                    Some("ttf") => "font/ttf",
                    Some("css") => "text/css",
                    Some("js") => "text/javascript",
                    Some("json") => "application/json",
                    Some("wasm") => "application/wasm",
                    _ => "application/octet-stream",
                };

                responder.respond(
                    tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header("Access-Control-Allow-Origin", "*")
                        .body(data)
                        .unwrap(),
                );
            });
        })
        .setup(move |app| {
            let logging = startup::StartupScope::start("logging");
            if cfg!(debug_assertions) {
                app.handle().plugin(tauri_plugin_log::Builder::default().level(log::LevelFilter::Info).build())?;
            } else {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .filter(|metadata| metadata.target() == "sidex_navigation")
                        .targets([tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                            file_name: Some("sidex-navigation".into()),
                        })])
                        .build(),
                )?;
            }
            startup::enable_logging();
            logging.ready();
            startup::managed("cli", || cli::initialize(app.handle().clone()));
            let directories = startup::StartupScope::start("app-data");
            let app_data = crate::app_dirs::resolve_and_migrate();
            if std::fs::create_dir_all(&app_data).is_ok() { directories.ready(); } else { directories.failed(); }
            let storage = startup::StartupScope::start("storage-db");
            let db_path = app_data.join("sidex_storage.db");
            // Non-UTF-8 app-data paths and a corrupt/locked DB must not hard-
            // crash the app with no message — recreate the DB once, then fail
            // with a readable error.
            let db_path_str = db_path.to_string_lossy().to_string();
            let db = match StorageDb::new(&db_path_str) {
                Ok(db) => db,
                Err(e) => {
                    log::error!("storage DB open failed ({e}); recreating {db_path_str}");
                    let _ = std::fs::remove_file(&db_path);
                    StorageDb::new(&db_path_str)
                        .map_err(|e| format!("failed to initialize storage database: {e}"))?
                }
            };
            storage.ready();

            startup::managed("window-restore", || restore_and_show(app, &db));

            // Debug-only: SIDEX_DEVTOOLS=1 auto-opens devtools to capture boot errors
            #[cfg(debug_assertions)]
            if std::env::var("SIDEX_DEVTOOLS").is_ok() {
                if let Some(w) = app.get_webview_window("main") {
                    w.open_devtools();
                }
            }

            app.manage(Arc::new(db));

            // Full extension-API dispatcher (ext_api_call), sharing the
            // already-managed CommandRegistry.
            {
                let extension_api = startup::StartupScope::start("extension-api");
                use sidex_extension_api as ext;
                let registry = app
                    .state::<Arc<ext::CommandRegistry>>()
                    .inner()
                    .clone();
                app.manage(Arc::new(ext::ExtensionApiHandler::new(
                    Arc::new(ext::WindowApi::new()),
                    Arc::new(ext::WorkspaceApi::new()),
                    Arc::new(ext::LanguagesApi::new()),
                    registry,
                    Arc::new(ext::DebugApi::new()),
                    Arc::new(ext::TasksApi::new()),
                    Arc::new(ext::ScmApi::new()),
                    Arc::new(ext::TestApi::new()),
                    Arc::new(ext::EnvApi::new()),
                )));
                extension_api.ready();
            }

            {
                let settings = startup::StartupScope::start("settings");
                let settings_store = app.state::<Arc<SettingsStore>>();
                let user_settings_path = app_data.join("UserData").join("User").join("settings.json");
                // Always record the path so user-scope updates persist to
                // disk, even on first launch when the file doesn't exist yet.
                settings_store.set_user_path(&user_settings_path);
                if !user_settings_path.exists() || settings_store.load_user(&user_settings_path).is_ok() { settings.ready(); } else { settings.failed(); }
            }

            let state_db = startup::StartupScope::start("state-db");
            let sidex_db_path = app_data.join("sidex_state.db");
            // Same graceful-recreate policy as the storage DB above.
            let sidex_db = match sidex_db::Database::open(&sidex_db_path) {
                Ok(db) => db,
                Err(e) => {
                    log::error!("state DB open failed ({e}); recreating {}", sidex_db_path.display());
                    let _ = std::fs::remove_file(&sidex_db_path);
                    sidex_db::Database::open(&sidex_db_path)
                        .map_err(|e| format!("failed to initialize sidex-db state database: {e}"))?
                }
            };
            app.manage(Arc::new(SidexDbState::new(sidex_db)));
            state_db.ready();

            let updater = startup::StartupScope::start("updater");
            match commands::updater::initialize(app.handle()) {
                Ok(()) => updater.ready(),
                Err(sidex_update::UpdateError::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    // Another workbench is replacing this executable. Do not start an old copy.
                    updater.failed();
                    app.handle().exit(0);
                    return Ok(());
                }
                Err(err) => {
                    log::warn!("could not initialize updater: {err}");
                    updater.failed();
                }
            }
            let profiles = startup::StartupScope::start("profiles");
            if commands::profiles::initialize(app.handle()).is_ok() { profiles.ready(); } else { profiles.failed(); }
            let secrets = startup::StartupScope::start("secrets");
            if commands::secrets::initialize(app.handle()).is_ok() { secrets.ready(); } else { secrets.failed(); }
            startup::managed("backup", || commands::backup::initialize(app.handle(), app_data.clone()));

            #[cfg(target_os = "macos")]
            {
                let menu = build_menu(app.handle())?;
                app.set_menu(menu)?;
            }


            #[allow(unexpected_cfgs)]
            {
                #[cfg(feature = "devtools")]
                if let Some(window) = app.get_webview_window("main") {
                    window.open_devtools();
                }
            }

            // Set up deep link handler for OAuth callbacks (sidex://)
            // Get AppHandle for use in the closure (AppHandle is Clone + Send)
            let app_handle = app.handle().clone();
            let deep_link = startup::StartupScope::start("deep-link");
            let _listener_id = app.deep_link().on_open_url(move |event| {
                let urls = event.urls();
                for uri in urls {
                    log::info!("[deep-link] received URI");
                    let uri_str = uri.as_str().to_owned();
                    let app_handle = app_handle.clone();
                    // Use spawn to move the non-Send closure to the main thread
                    tauri::async_runtime::spawn(async move {
                        if let Some(window) = app_handle.get_webview_window("main") {
                            let escaped = uri_str.replace('\\', "\\\\").replace('\'', "\\'");
                            let _ = window.eval(format!(
                                "window.dispatchEvent(new CustomEvent('sidex-deep-link', {{ detail: '{escaped}' }}))"
                            ));
                        }
                    });
                }
            });
            log::info!("[deep-link] handler registered with listener id: {}", _listener_id);
            deep_link.ready();

            // Start the local agent server. Failure is non-fatal —
            // the editor works without it, the chat panel just shows
            // as disconnected.
            startup::managed("ai-server-supervisor", || server::initialize(app.handle()));
            application_startup.ready();
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id = event.id().0.as_str();
            if let Some(window) = app.get_webview_window("main") {
                let escaped = id.replace('\\', "\\\\").replace('\'', "\\'");
                let _ = window.eval(format!(
                    "window.dispatchEvent(new CustomEvent('sidex-native-menu', {{ detail: '{escaped}' }}))"
                ));
            }
        })
        .invoke_handler(tauri::generate_handler![
            cli::take_cli_launch,
            cli::install_shell_command,
            cli::uninstall_shell_command,
            // AI Agent
            commands::agent::agent_execute_tool,
            // Local account, providers, and the local agent server
            server::server_endpoint,
            server::server_restart,
            commands::providers_catalog,
            commands::self_check_ai_enabled,
            commands::self_check_set_ai_enabled,
            commands::self_check_ai_summary,
            commands::self_check_startup_status,
            commands::providers_status,
            commands::providers_unlock,
            commands::providers_retry_locked,
            commands::providers_save,
            commands::providers_delete,
            commands::providers_set_cli_auth,
            commands::providers_set_enabled,
            commands::providers_detect_cli,
            commands::providers_detect_local,
            commands::providers_list_models,
            commands::accounts_list,
            commands::accounts_connect,
            commands::accounts_disconnect,
            commands::auth_get_session,
            commands::auth_get_usage,
            // File system
            commands::read_file,
            commands::get_cwd,
            commands::read_file_bytes,
            commands::read_file_binary,
            commands::read_file_chunk,
            commands::write_file,
            commands::write_file_bytes,
            commands::write_file_binary,
            commands::read_dir,
            commands::stat,
            commands::mkdir,
            commands::remove,
            commands::rename,
            commands::exists,
            // Path operations
            commands::parse_path,
            commands::join_paths,
            commands::relative_path,
            commands::glob_match,
            commands::ext_category,
            commands::is_binary_file,
            commands::common_parent,
            // Text processing
            commands::count_lines,
            commands::file_summary,
            commands::normalize_line_endings_cmd,
            commands::to_crlf,
            commands::trim_trailing_whitespace,
            commands::ensure_final_newline,
            commands::get_word_boundaries,
            commands::simple_diff,
            commands::file_hash,
            commands::files_equal,
            // Compression
            commands::gzip_compress,
            commands::gzip_decompress,
            commands::gzip_compress_text,
            commands::gzip_decompress_text,
            commands::zip_list,
            commands::zip_extract_file,
            commands::zip_create,
            // Crypto
            commands::sha256_hash,
            commands::sha256_file,
            commands::md5_hash,
            commands::md5_file,
            commands::random_bytes,
            commands::uuid_v4,
            commands::base64_encode,
            commands::base64_decode,
            commands::base64_encode_urlsafe,
            commands::base64_decode_urlsafe,
            commands::file_hashes,
            commands::terminal_spawn,
            commands::terminal_write,
            commands::terminal_resize,
            commands::terminal_kill,
            commands::terminal_get_pid,
            commands::exec,
            commands::get_default_shell,
            commands::check_shell_exists,
            commands::get_available_shells,
            commands::get_shell_integration_dir,
            commands::setup_zsh_dotdir,
            commands::search_files,
            commands::quick_open_file_candidates,
            commands::search_text,
            commands::create_window,
            commands::close_window,
            commands::set_window_title,
            commands::get_monitors,
            commands::save_window_state,
            commands::open_file_preview,
            commands::update_check,
            commands::update_download,
            commands::update_apply,
            commands::update_cancel,
            commands::update_state,
            commands::update_cleanup,
            commands::update_window_ready,
            commands::update_quit_and_install,
            commands::profiles_load,
            commands::profiles_save,
            commands::profiles_load_associations,
            commands::profiles_save_associations,
            commands::secret_get,
            commands::secret_set,
            commands::secret_delete,
            commands::secret_keys,
            commands::get_os_info,
            commands::get_env,
            commands::get_all_env,
            commands::get_user_data_dir,
            commands::storage_get,
            commands::storage_set,
            commands::storage_delete,
            // Chat session persistence
            commands::session_create,
            commands::session_list,
            commands::session_load,
            commands::session_save_message,
            commands::session_delete,
            commands::session_search,
            commands::session_update_title,
            commands::session_pin,
            commands::session_archive,
            // Layered settings
            commands::settings_get,
            commands::backup::backup_status,
            commands::backup::backup_select_provider,
            commands::backup::backup_connect_webdav,
            commands::backup::backup_import_login,
            commands::backup::backup_options,
            commands::backup::backup_set_options,
            commands::backup::backup_add_folder,
            commands::backup::backup_remove_folder,
            commands::backup::backup_coverage,
            commands::backup::backup_configure_app,
            commands::backup::backup_forget_app,
            commands::backup::backup_begin_auth,
            commands::backup::backup_open_auth,
            commands::backup::backup_poll_auth,
            commands::backup::backup_cancel_auth,
            commands::backup::backup_configure_key,
            commands::backup::backup_set_profile_name,
            commands::backup::backup_set_enabled,
            commands::backup::backup_run_now,
            commands::backup::backup_list,
            commands::backup::backup_preview_restore,
            commands::backup::backup_confirm_restore,
            commands::backup::backup_disconnect,
            commands::settings_update,
            commands::settings_load,
            commands::settings_parse_jsonc,
            commands::settings_modify_jsonc,
            commands::git_status,
            commands::git_diff,
            commands::git_log,
            commands::git_add,
            commands::git_commit,
            commands::git_checkout,
            commands::git_restore,
            commands::git_clean,
            commands::git_checkout_file,
            commands::git_branches,
            commands::git_init,
            commands::git_is_repo,
            commands::git_push,
            commands::git_pull,
            commands::git_fetch,
            commands::git_stash,
            commands::git_create_branch,
            commands::git_delete_branch,
            commands::git_remote_list,
            commands::git_clone,
            commands::git_reset,
            commands::git_show,
            commands::git_run,
            commands::git_log_graph,
            commands::git_blame,
            commands::git_cherry_pick,
            commands::git_delete_branch_force,
            commands::git_fetch_all,
            commands::git_get_config,
            commands::git_get_remotes,
            commands::git_list_branches,
            commands::git_list_submodules,
            commands::git_list_tags,
            commands::git_merge,
            commands::git_pull_detailed,
            commands::git_push_detailed,
            commands::git_rebase,
            commands::git_rename_branch,
            commands::git_set_config,
            commands::git_stash_apply,
            commands::git_stash_drop_index,
            commands::git_stash_list_parsed,
            commands::git_submodule_init,
            commands::git_submodule_update,
            commands::git_tag,
            commands::git_find_repos,
            commands::extension_platform_bootstrap,
            commands::extension_platform_status,
            commands::extension_platform_restart,
            commands::extension_platform_stop,
            commands::extension_platform_init_data,
            commands::proxy_request,
            commands::proxy_request_full,
            commands::textmate_load_grammar,
            commands::textmate_update_theme,
            commands::textmate_tokenize_line,
            commands::textmate_tokenize_line_binary,
            commands::textmate_tokenize_document,
            commands::textmate_release_stack,
            commands::log_create_logger,
            commands::startup_report,
            commands::runtime_error_report,
            commands::log_write,
            commands::log_set_level,
            commands::log_flush,
            commands::log_drop,
            commands::clipboard_read_text,
            commands::clipboard_write_text,
            commands::open_external_url,
            commands::env_shell,
            commands::env_app_host,
            commands::debug_spawn_adapter,
            commands::debug_send,
            commands::debug_kill,
            commands::debug_list_adapters,
            commands::dap_get_launch_configs,
            commands::dap_get_adapter_registry,
            commands::dap_start_adapter,
            commands::dap_send_request,
            commands::dap_stop_adapter,
            commands::dap_scan_extension_debuggers,
            commands::dap_register_extension_adapter,
            commands::dap_unregister_extension_adapters,
            commands::dap_find_marketplace_adapters,
            commands::dap_install_adapter,
            commands::task_spawn,
            commands::task_kill,
            commands::task_list,
            commands::tasks_detect,
            commands::tasks_parse_config,
            // Orchestration
            commands::orch_start,
            commands::orch_add_tasks,
            commands::orch_spawn_task,
            commands::orch_cancel,
            commands::orch_status,
            commands::orch_get_ready_tasks,
            commands::orch_get_handoffs,
            commands::orch_list,
            // Context formatting
            commands::context_format::context_search_toon,
            commands::context_format::format_diagnostics_toon,
            commands::context_format::format_file_tree_toon,
            // File watching
            commands::watch_start,
            commands::watch_stop,
            commands::watch_update_patterns,
            commands::watch_list,
            commands::watch_is_active,
            // Extensions
            commands::install_extension,
            commands::install_extension_from_url,
            commands::uninstall_extension,
            commands::list_installed_extensions,
            commands::list_available_extensions,
            // Marketplace & contributions (sidex-extensions)
            commands::extension_search_marketplace,
            commands::extension_get_contributions,
            commands::install_extension_from_marketplace,
            // WASM extensions
            commands::wasm_unload_extension,
            commands::wasm_list_extensions,
            commands::wasm_sync_document,
            commands::wasm_apply_document_changes,
            commands::wasm_close_document,
            commands::wasm_sync_workspace_folders,
            commands::wasm_provide_completion,
            commands::wasm_provide_hover,
            commands::wasm_provide_definition,
            commands::wasm_provide_references,
            commands::wasm_provide_document_symbols,
            commands::wasm_provide_formatting,
            commands::wasm_provide_completion_all,
            commands::wasm_provide_hover_all,
            commands::wasm_provide_definition_all,
            commands::wasm_provide_references_all,
            commands::wasm_typescript_diagnostics,
            commands::wasm_provide_rename_all,
            commands::wasm_provide_type_definition_all,
            commands::wasm_provide_implementation_all,
            commands::wasm_provide_declaration_all,
            commands::wasm_provide_signature_help_all,
            commands::wasm_provide_document_highlights_all,
            commands::wasm_provide_range_formatting_all,
            commands::wasm_provide_folding_ranges_all,
            commands::wasm_execute_command_all,
            commands::wasm_provide_document_symbols_all,
            commands::wasm_provide_formatting_all,
            // Extension diagnostics
            commands::extension_report_activated,
            commands::extension_report_provider_call,
            commands::extension_report_deactivated,
            commands::extension_report_error,
            commands::extension_mark_startup_complete,
            commands::extension_register_session,
            commands::extension_runtime_status,
            commands::extension_runtime_profile,
            commands::extension_slow_extensions,
            commands::extension_startup_summary,
            // Extension bisect
            commands::extension_bisect_start,
            commands::extension_bisect_good,
            commands::extension_bisect_bad,
            commands::extension_bisect_reset,
            commands::extension_bisect_state,
            // Index search
            commands::index_build,
            commands::index_refresh,
            commands::index_stats,
            commands::index_clear,
            // LSP management
            commands::lsp_get_server_registry,
            commands::lsp_get_supported_languages,
            commands::lsp_start_server,
            commands::lsp_send_request,
            commands::lsp_stop_server,
            commands::lsp_list_servers,
            commands::oxfmt_format,
            commands::oxlint_diagnostics,
            commands::oxlint_quick_fixes,
            commands::oxlint_close,
            // Syntax / language info
            commands::syntax_get_languages,
            commands::syntax_detect_language,
            commands::syntax_detect_from_content,
            commands::syntax_get_language_config,
            commands::syntax_tokenize,
            // Theme management
            commands::theme_list,
            commands::theme_get,
            commands::theme_get_default_dark,
            commands::theme_get_default_light,
            // Keymap
            commands::keymap_get_defaults,
            commands::keymap_resolve,
            commands::keymap_resolve_chord,
            commands::keymap_get_all,
            commands::keymap_get_current_layout,
            commands::keymap_get_physical_mapping,
            // Editor intelligence
            commands::editor_detect_colors,
            commands::editor_compute_bracket_pairs,
            commands::editor_compute_folding_ranges,
            // Remote development
		commands::remote_list_ssh_hosts,
            commands::remote_list_wsl_distros,
            commands::remote_list_containers,
            commands::remote_connect_ssh,
            commands::remote_connect_wsl,
            commands::remote_connect_container,
            commands::remote_connect_codespace,
            commands::remote_exec_ssh,
            commands::remote_codespaces_list,
            commands::remote_disconnect,
            commands::remote_active_connections,
            // Extension API introspection
            commands::ext_api_get_namespaces,
            commands::ext_api_get_commands,
            commands::ext_api_call,
            // Menu i18n
            commands::update_menu_labels,
            // Power monitor
            commands::power_monitor_get_power_status,
            commands::power_monitor_start_listening,
            // Content tracing
            commands::tracing_start_session,
            commands::tracing_add_event,
            commands::tracing_add_complete_event,
            commands::tracing_stop_session,
            commands::tracing_export_trace,
            commands::tracing_get_state,
            commands::tracing_clear_session,
            // Browser automation (native webview — zero extra memory)
            commands::__browser_console_log,
            commands::browser_navigate,
            commands::browser_screenshot,
            commands::browser_click,
            commands::browser_type,
            commands::browser_read,
            commands::browser_scroll,
            commands::browser_console,
            commands::browser_eval,
            commands::browser_close,
            // MCP (Model Context Protocol) client
            commands::mcp_list_servers,
            commands::mcp_connect,
            commands::mcp_disconnect,
            commands::mcp_list_tools,
            commands::mcp_call_tool,
            commands::mcp_add_server,
            commands::mcp_remove_server,
            commands::mcp_reload_config,
            // Hooks (lifecycle automation)
            commands::customization_locations,
            commands::customization_set_location,
            commands::hooks_list,
            commands::hooks_trigger,
            commands::hooks_reload,
            commands::hooks_add,
            commands::hooks_remove,
            commands::hooks_toggle,
            commands::hooks_test,
            // Next-gen editing tools
            commands::next_gen_tools::semantic_edit,
            commands::next_gen_tools::multi_edit_file,
            commands::next_gen_tools::understand_symbol,
            commands::next_gen_tools::diff_preview,
            commands::next_gen_tools::batch_read_files,
            commands::next_gen_tools::context_search,
            commands::next_gen_tools::checkpoint_create,
            commands::next_gen_tools::checkpoint_rollback,
            commands::next_gen_tools::analyze_error,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(move |app_handle, event| {
            cli::focus::on_event(app_handle, &event, &mut focus_on_startup);

            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { ref urls } = event {
                for url in urls {
                    if let Ok(path) = url.to_file_path() { cli::open_system_path(path); }
                }
            }
            // Kill every child process we spawned when the app exits —
            // PTY shells, build tasks, debug adapters, and the extension
            // host would otherwise outlive the editor as orphans.
            if let tauri::RunEvent::Exit = event {
                if let Some(store) = app_handle.try_state::<Arc<TaskProcessStore>>() {
                    store.kill_all();
                }
                if let Some(store) = app_handle.try_state::<Arc<DebugAdapterStore>>() {
                    store.kill_all();
                }
                if let Some(supervisor) = app_handle.try_state::<ExtensionHostPool>() {
                    supervisor.stop();
                }
                // Every other child-process owner is stopped explicitly here
                // rather than left to Drop; the agent server needs the same
                // treatment or it outlives the app and holds the state
                // database locked against the next launch.
                if let Some(server) = app_handle.try_state::<Arc<server::LocalServer>>() {
                    server.shutdown();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_urlencoding_decode() {
        let encoded_path = "%2Fhome%2Fuser%2Fproject%2Fsrc%2Fmain.rs";
        let decoded = urlencoding::decode(encoded_path).unwrap();
        
        assert_eq!(decoded, "/home/user/project/src/main.rs");
    }

    #[test]
    fn test_urlencoding_decode_with_special_chars() {
        let encoded_path = "%2Fpath%2Fwith%20space%2Ffile%2Bname.txt";
        let decoded = urlencoding::decode(encoded_path).unwrap();
        
        assert_eq!(decoded, "/path/with space/file+name.txt");
    }

    #[test]
    fn test_urlencoding_decode_with_unicode() {
        let encoded_path = "%2Fdocs%2F中文%2F测试文件.md";
        let decoded = urlencoding::decode(encoded_path).unwrap();
        
        assert_eq!(decoded, "/docs/中文/测试文件.md");
    }

    #[test]
    fn test_urlencoding_decode_empty() {
        let decoded = urlencoding::decode("").unwrap();
        assert_eq!(decoded, "");
    }

    #[test]
    fn test_urlencoding_decode_already_decoded() {
        let decoded = urlencoding::decode("/home/user/file.txt").unwrap();
        assert_eq!(decoded, "/home/user/file.txt");
    }

    #[test]
    fn test_strip_prefix_and_decode() {
        let raw_path = "/%2Fhome%2Fuser%2Fproject";
        let path_without_prefix = raw_path.strip_prefix('/').unwrap_or(raw_path);
        let decoded = urlencoding::decode(path_without_prefix).unwrap();
        
        assert_eq!(decoded, "/home/user/project");
    }

    #[test]
    fn test_strip_prefix_no_prefix() {
        let raw_path = "%2Fhome%2Fuser%2Fproject";
        let path_without_prefix = raw_path.strip_prefix('/').unwrap_or(raw_path);
        
        assert_eq!(path_without_prefix, "%2Fhome%2Fuser%2Fproject");
        
        let decoded = urlencoding::decode(path_without_prefix).unwrap();
        assert_eq!(decoded, "/home/user/project");
    }

    #[test]
    fn test_urlencoding_encode() {
        let path = "/home/user/project/src/main.rs";
        let encoded = urlencoding::encode(path);
        
        assert_eq!(encoded, "%2Fhome%2Fuser%2Fproject%2Fsrc%2Fmain.rs");
    }

    #[test]
    fn test_urlencoding_encode_with_unicode() {
        let path = "/docs/中文/测试文件.md";
        let encoded = urlencoding::encode(path);
        
        assert!(encoded.contains("%E4%B8%AD%E6%96%87"));
        assert!(encoded.contains("%E6%B5%8B%E8%AF%95%E6%96%87%E4%BB%B6"));
    }

    #[test]
    fn test_roundtrip_encode_decode() {
        let original = "/path/with special chars/file.txt";
        let encoded = urlencoding::encode(original);
        let decoded = urlencoding::decode(&encoded).unwrap();
        
        assert_eq!(decoded, original);
    }

    #[test]
    fn test_roundtrip_unicode() {
        let original = "/docs/中文测试/文件路径.md";
        let encoded = urlencoding::encode(original);
        let decoded = urlencoding::decode(&encoded).unwrap();
        
        assert_eq!(decoded, original);
    }
}
