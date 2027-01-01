//! Only a process starting a team needs the independent executor webview.
//! Other workbenches send RPCs to it and may disappear without cancelling it.
use super::team_peer::{Peer, PeerList};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{
    utils::config::BackgroundThrottlingPolicy, AppHandle, Emitter, Manager, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};
use tokio::sync::{oneshot, Notify, OnceCell};
use uuid::Uuid;

pub const LABEL: &str = "sidex-team-host";
const MAIN: &str = "main";
const CALL_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Default)]
pub struct TeamHost {
    peer: OnceCell<Peer>,
    creating: tokio::sync::Mutex<()>,
    ready: AtomicBool,
    loaded: Notify,
    busy: AtomicBool,
    generation: AtomicU64,
    closed: AtomicBool,
    requests: Mutex<HashMap<String, oneshot::Sender<Value>>>,
}

fn require(window: &WebviewWindow, label: &str) -> Result<(), String> {
    if window.label() == label {
        Ok(())
    } else {
        Err("Invalid team caller".into())
    }
}

impl TeamHost {
    async fn peer(&self, app: &AppHandle) -> Result<&Peer, String> {
        self.peer
            .get_or_try_init(|| async {
                let root = dirs::data_local_dir()
                    .ok_or("Local data directory unavailable")?
                    .join("SideX")
                    .join("team-ipc-v1");
                let handle = app.clone();
                Peer::listen(root, move |client, request| {
                    let app = handle.clone();
                    async move { dispatch(&app, client, request).await }
                })
                .await
                .map_err(|e| e.to_string())
            })
            .await
    }

    fn registered(&self) -> Result<&Peer, String> {
        self.peer
            .get()
            .ok_or_else(|| "Team host unavailable".to_owned())
    }

    async fn create(&self, app: &AppHandle) -> Result<(), String> {
        let _guard = self.creating.lock().await;
        if self.ready.load(Ordering::Acquire) {
            return Ok(());
        }
        if app.get_webview_window(LABEL).is_none() {
            WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("team-host.html".into()))
                .visible(false)
                .focused(false)
                .skip_taskbar(true)
                .use_https_scheme(true)
                .background_throttling(BackgroundThrottlingPolicy::Disabled)
                .build()
                .map_err(|e| e.to_string())?;
        }
        let wait = async {
            while !self.ready.load(Ordering::Acquire) {
                self.loaded.notified().await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .is_err()
        {
            if let Some(host) = app.get_webview_window(LABEL) {
                let _ = host.destroy();
            }
            return Err("后台协作服务启动超时".into());
        }
        Ok(())
    }
}

async fn dispatch(app: &AppHandle, client: String, request: Value) -> Result<Value, String> {
    let state = app.state::<TeamHost>();
    if !state.ready.load(Ordering::Acquire) {
        return Err("后台任务宿主未就绪".into());
    }
    let id = Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    state
        .requests
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(id.clone(), tx);
    let result = async {
        app.emit_to(
            LABEL,
            "sidex-team-request",
            json!({"id":id,"client":client,"request":request}),
        )
        .map_err(|e| e.to_string())?;
        tokio::time::timeout(CALL_TIMEOUT, rx)
            .await
            .map_err(|_| "后台协作请求超时")?
            .map_err(|_| "后台任务宿主已退出".to_string())
    }
    .await;
    state
        .requests
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&id);
    result
}

#[tauri::command]
pub async fn team_host_list(app: AppHandle, window: WebviewWindow) -> Result<PeerList, String> {
    require(&window, MAIN)?;
    app.state::<TeamHost>()
        .peer(&app)
        .await?
        .list()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn team_host_call(
    app: AppHandle,
    window: WebviewWindow,
    host: String,
    request: Value,
) -> Result<Value, String> {
    require(&window, MAIN)?;
    let state = app.state::<TeamHost>();
    let peer = state.peer(&app).await?;
    if host != peer.id() {
        return peer.call(&host, request).await;
    }
    if request["type"] == "start" {
        state.create(&app).await?;
    }
    dispatch(&app, peer.id().to_owned(), request).await
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn team_host_ready(
    window: WebviewWindow,
    state: tauri::State<'_, TeamHost>,
) -> Result<(), String> {
    require(&window, LABEL)?;
    state.registered()?.host(true).map_err(|e| e.to_string())?;
    state.ready.store(true, Ordering::Release);
    state.loaded.notify_one();
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn team_host_reply(
    window: WebviewWindow,
    state: tauri::State<'_, TeamHost>,
    id: String,
    result: Value,
) -> Result<(), String> {
    require(&window, LABEL)?;
    if let Some(tx) = state
        .requests
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&id)
    {
        let _ = tx.send(result);
    }
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn team_host_busy(app: AppHandle, window: WebviewWindow, busy: bool) -> Result<(), String> {
    require(&window, LABEL)?;
    let state = app.state::<TeamHost>();
    state.busy.store(busy, Ordering::Release);
    state.generation.fetch_add(1, Ordering::AcqRel);
    if !busy && state.closed.load(Ordering::Acquire) {
        retire(&app);
    }
    Ok(())
}

#[tauri::command]
pub async fn team_host_dirty(
    app: AppHandle,
    window: WebviewWindow,
    paths: Vec<String>,
) -> Result<(), String> {
    require(&window, MAIN)?;
    app.state::<TeamHost>().peer(&app).await?.dirty(paths);
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn team_host_claim(
    window: WebviewWindow,
    state: tauri::State<'_, TeamHost>,
    session: String,
) -> Result<bool, String> {
    require(&window, LABEL)?;
    state
        .registered()?
        .claim(&session)
        .map_err(|e| e.to_string())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn team_host_release(
    window: WebviewWindow,
    state: tauri::State<'_, TeamHost>,
    session: String,
) -> Result<(), String> {
    require(&window, LABEL)?;
    state.registered()?.release(&session);
    Ok(())
}

pub async fn require_clean(app: &AppHandle, path: &Path) -> Result<std::fs::File, String> {
    let state = app.state::<TeamHost>();
    let peer = state.registered()?;
    let guard = peer.lock_write(path)?;
    peer.require_clean(path).await?;
    Ok(guard)
}

pub fn running(app: &AppHandle) -> bool {
    app.state::<TeamHost>().busy.load(Ordering::Acquire)
}

pub fn destroyed(app: &AppHandle, label: &str) {
    let state = app.state::<TeamHost>();
    match label {
        MAIN => {
            state.closed.store(true, Ordering::Release);
            if let Some(peer) = state.peer.get() {
                peer.close_editor();
            }
            if app.get_webview_window(LABEL).is_some() {
                #[cfg(unix)]
                crate::cli::release_primary();
                if !running(app) {
                    retire(app);
                }
            }
        }
        LABEL => {
            state.ready.store(false, Ordering::Release);
            state.busy.store(false, Ordering::Release);
            if let Some(peer) = state.peer.get() {
                let _ = peer.host(false);
            }
            state
                .requests
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clear();
        }
        _ => {}
    }
}

// Leave a short grace period for another window to read the final report.
// Explicit Quit still uses the application's normal process shutdown path.
fn retire(app: &AppHandle) {
    let handle = app.clone();
    let generation = app.state::<TeamHost>().generation.load(Ordering::Acquire);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let state = handle.state::<TeamHost>();
        if state.generation.load(Ordering::Acquire) == generation
            && !running(&handle)
            && handle.get_webview_window(MAIN).is_none()
        {
            if let Some(host) = handle.get_webview_window(LABEL) {
                let _ = host.destroy();
            }
        }
    });
}
