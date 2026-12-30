use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use globset::{Glob, GlobSetBuilder};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sidex_settings::customizations::{
    Hook, HookAction, HookDocument, HookEvent, Kind, Locations, LOCATIONS_FILE,
};
use tauri::State;
use tokio::process::Command;

const DEFAULT_TIMEOUT_MS: u64 = 30_000;

pub(crate) fn locations_file() -> PathBuf {
    crate::app_dirs::app_data_dir().join(LOCATIONS_FILE)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookResult {
    pub hook_name: String,
    pub success: bool,
    pub output: Option<String>,
    pub error: Option<String>,
    pub action_taken: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookTriggerRequest {
    pub event: HookEvent,
    pub context: HookContext,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookContext {
    pub file_path: Option<String>,
    pub tool_name: Option<String>,
    pub tool_output: Option<String>,
    pub cwd: String,
}

// ─── State ───────────────────────────────────────────────────────────────────

// Resolve the user file at the point of use. Edits in the workbench or
// another window must not be overwritten from a stale in-memory snapshot.
pub struct HooksState {
    updates: Mutex<()>,
    default_hooks: PathBuf,
}

impl HooksState {
    pub fn default_global() -> Self {
        Self {
            updates: Mutex::new(()),
            default_hooks: crate::app_dirs::app_data_dir().join("hooks.json"),
        }
    }

    fn path(&self) -> Result<PathBuf, String> {
        Ok(Locations::load(&locations_file())?
            .hooks
            .unwrap_or_else(|| self.default_hooks.clone()))
    }

    fn desktop_hooks(&self) -> Result<Vec<Hook>, String> {
        HookDocument::read_desktop(&self.path()?)
    }

    fn update(
        &self,
        edit: impl FnOnce(&mut Vec<Value>) -> Result<(), String>,
    ) -> Result<(), String> {
        let _lock = self.updates.lock().map_err(|e| e.to_string())?;
        let path = self.path()?;
        let mut doc = HookDocument::read(&path)?;
        edit(&mut doc.hooks)?;
        doc.save(&path)
    }
}

#[tauri::command]
pub fn customization_locations(state: State<'_, HooksState>) -> Result<Value, String> {
    let overrides = Locations::load(&locations_file())?;
    Ok(json!({"overrides": overrides, "defaultHooks": state.default_hooks}))
}

#[tauri::command]
pub fn customization_set_location(
    state: State<'_, HooksState>,
    kind: Kind,
    path: Option<PathBuf>,
) -> Result<(), String> {
    let _lock = state.updates.lock().map_err(|e| e.to_string())?;
    Locations::set(&locations_file(), kind, path)
}

// ─── Matching ────────────────────────────────────────────────────────────────

fn matches_hook(hook: &Hook, event: &HookEvent, ctx: &HookContext) -> bool {
    if hook.event != *event || !hook.enabled {
        return false;
    }

    let Some(matchers) = &hook.matchers else {
        return true;
    };

    if let Some(patterns) = &matchers.file_patterns {
        let file_path = match &ctx.file_path {
            Some(p) => p.as_str(),
            None => return false,
        };
        if !matches_any_glob(patterns, file_path) {
            return false;
        }
    }

    if let Some(tool_names) = &matchers.tool_names {
        let tool = match &ctx.tool_name {
            Some(t) => t.as_str(),
            None => return false,
        };
        if !tool_names.iter().any(|name| name == tool) {
            return false;
        }
    }

    if let Some(pattern) = &matchers.content_match {
        let content = ctx.tool_output.as_deref().unwrap_or("");
        match Regex::new(pattern) {
            Ok(re) => {
                if !re.is_match(content) {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }

    true
}

fn matches_any_glob(patterns: &[String], path: &str) -> bool {
    let mut builder = GlobSetBuilder::new();
    for pat in patterns {
        if let Ok(g) = Glob::new(pat) {
            builder.add(g);
        }
    }
    match builder.build() {
        Ok(set) => !set.matches(path).is_empty(),
        Err(_) => false,
    }
}

// ─── Execution ───────────────────────────────────────────────────────────────

async fn execute_hook(app: &tauri::AppHandle, hook: &Hook, ctx: &HookContext) -> HookResult {
    match &hook.action {
        HookAction::Command {
            command,
            args,
            cwd,
            timeout_ms,
        } => {
            execute_command(
                hook,
                command,
                args.as_deref(),
                cwd.as_deref(),
                ctx,
                *timeout_ms,
            )
            .await
        }

        HookAction::Script { path, timeout_ms } => {
            execute_script(app, hook, path, ctx, *timeout_ms).await
        }

        HookAction::InjectMessage { content, role } => HookResult {
            hook_name: hook.name.clone(),
            success: true,
            output: Some(
                serde_json::json!({
                    "content": content,
                    "role": role.as_deref().unwrap_or("system"),
                })
                .to_string(),
            ),
            error: None,
            action_taken: "injected message".into(),
        },

        HookAction::Reject { reason } => HookResult {
            hook_name: hook.name.clone(),
            success: true,
            output: Some(reason.clone()),
            error: None,
            action_taken: "rejected".into(),
        },
    }
}

async fn execute_command(
    hook: &Hook,
    command: &str,
    args: Option<&[String]>,
    cwd: Option<&str>,
    ctx: &HookContext,
    timeout_ms: Option<u64>,
) -> HookResult {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS));

    let mut cmd = Command::new(command);
    if let Some(a) = args {
        cmd.args(a);
    }
    cmd.current_dir(cwd.unwrap_or(&ctx.cwd));
    inject_env_vars(&mut cmd, ctx);

    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(output)) => {
            let stdout = String::from_utf8_lossy(&output.stdout).to_string();
            let stderr = String::from_utf8_lossy(&output.stderr).to_string();
            let success = output.status.success();

            HookResult {
                hook_name: hook.name.clone(),
                success,
                output: if stdout.is_empty() {
                    None
                } else {
                    Some(stdout)
                },
                error: if stderr.is_empty() {
                    None
                } else {
                    Some(stderr)
                },
                action_taken: "ran command".into(),
            }
        }
        Ok(Err(e)) => HookResult {
            hook_name: hook.name.clone(),
            success: false,
            output: None,
            error: Some(format!("Failed to spawn command: {e}")),
            action_taken: "ran command".into(),
        },
        Err(_) => HookResult {
            hook_name: hook.name.clone(),
            success: false,
            output: None,
            error: Some(format!("Command timed out after {timeout_ms:?}ms")),
            action_taken: "ran command".into(),
        },
    }
}

async fn execute_script(
    app: &tauri::AppHandle,
    hook: &Hook,
    path: &str,
    ctx: &HookContext,
    timeout_ms: Option<u64>,
) -> HookResult {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS));
    let script_path = Path::new(path);

    if !script_path.exists() {
        return HookResult {
            hook_name: hook.name.clone(),
            success: false,
            output: None,
            error: Some(format!("Script not found: {path}")),
            action_taken: "ran script".into(),
        };
    }

    let interpreter = detect_interpreter(path);
    let interpreter = if interpreter == "bun" {
        match super::extension_platform::resolve_extension_runtime(app) {
            Ok(runtime) => runtime.path,
            Err(error) => return HookResult {
                hook_name: hook.name.clone(), success: false, output: None,
                error: Some(error), action_taken: "ran script".into(),
            },
        }
    } else {
        interpreter
    };
    let mut cmd = Command::new(&interpreter);
    cmd.arg(path);
    cmd.current_dir(&ctx.cwd);
    inject_env_vars(&mut cmd, ctx);

    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(output)) => {
            let stdout = String::from_utf8_lossy(&output.stdout).to_string();
            let stderr = String::from_utf8_lossy(&output.stderr).to_string();
            let success = output.status.success();

            HookResult {
                hook_name: hook.name.clone(),
                success,
                output: if stdout.is_empty() {
                    None
                } else {
                    Some(stdout)
                },
                error: if stderr.is_empty() {
                    None
                } else {
                    Some(stderr)
                },
                action_taken: "ran script".into(),
            }
        }
        Ok(Err(e)) => HookResult {
            hook_name: hook.name.clone(),
            success: false,
            output: None,
            error: Some(format!("Failed to run script: {e}")),
            action_taken: "ran script".into(),
        },
        Err(_) => HookResult {
            hook_name: hook.name.clone(),
            success: false,
            output: None,
            error: Some(format!("Script timed out after {timeout_ms:?}ms")),
            action_taken: "ran script".into(),
        },
    }
}

fn inject_env_vars(cmd: &mut Command, ctx: &HookContext) {
    cmd.env("SIDEX_CWD", &ctx.cwd);
    cmd.env("SIDEX_EVENT", format!("{:?}", ctx.file_path));
    if let Some(f) = &ctx.file_path {
        cmd.env("SIDEX_FILE", f);
    }
    if let Some(t) = &ctx.tool_name {
        cmd.env("SIDEX_TOOL", t);
    }
}

fn detect_interpreter(path: &str) -> String {
    match Path::new(path).extension().and_then(|e| e.to_str()) {
        Some("py") => "python3".into(),
        Some("rb") => "ruby".into(),
        Some("js") | Some("ts") => "bun".into(),
        Some("sh") | Some("bash") => "bash".into(),
        Some("zsh") => "zsh".into(),
        _ => "sh".into(),
    }
}

// ─── Tauri Commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub fn hooks_list(state: State<'_, HooksState>) -> Result<Vec<Value>, String> {
    Ok(HookDocument::read(&state.path()?)?.hooks)
}

#[tauri::command]
pub async fn hooks_trigger(
    app: tauri::AppHandle,
    state: State<'_, HooksState>,
    request: HookTriggerRequest,
) -> Result<Vec<HookResult>, String> {
    let hooks: Vec<Hook> = state
        .desktop_hooks()?
        .into_iter()
        .filter(|h| matches_hook(h, &request.event, &request.context))
        .collect();

    let mut results = Vec::with_capacity(hooks.len());
    for hook in &hooks {
        let result = execute_hook(&app, hook, &request.context).await;

        if matches!(hook.action, HookAction::Reject { .. }) && result.success {
            results.push(result);
            break;
        }

        results.push(result);
    }

    Ok(results)
}

#[tauri::command]
pub fn hooks_reload(state: State<'_, HooksState>) -> Result<(), String> {
    state.desktop_hooks().map(|_| ())
}

#[tauri::command]
pub fn hooks_add(state: State<'_, HooksState>, hook: Hook) -> Result<(), String> {
    state.update(|hooks| {
        if hooks.iter().any(|h| h["name"] == hook.name) {
            return Err(format!("Hook '{}' already exists", hook.name));
        }
        hooks.push(serde_json::to_value(hook).map_err(|e| e.to_string())?);
        Ok(())
    })
}

#[tauri::command]
pub fn hooks_remove(state: State<'_, HooksState>, name: String) -> Result<(), String> {
    state.update(|hooks| {
        let before = hooks.len();
        hooks.retain(|h| h["name"] != name);
        if hooks.len() == before {
            return Err(format!("Hook '{name}' not found"));
        }
        Ok(())
    })
}

#[tauri::command]
pub fn hooks_toggle(
    state: State<'_, HooksState>,
    name: String,
    enabled: bool,
) -> Result<(), String> {
    state.update(|hooks| {
        let hook = hooks
            .iter_mut()
            .find(|h| h["name"] == name)
            .ok_or_else(|| format!("Hook '{name}' not found"))?;
        hook["enabled"] = Value::Bool(enabled);
        Ok(())
    })
}

#[tauri::command]
pub async fn hooks_test(
    app: tauri::AppHandle,
    state: State<'_, HooksState>,
    name: String,
    context: HookContext,
) -> Result<HookResult, String> {
    let hook = state
        .desktop_hooks()?
        .into_iter()
        .find(|h| h.name == name)
        .ok_or_else(|| format!("Hook '{name}' not found"))?;
    Ok(execute_hook(&app, &hook, &context).await)
}
