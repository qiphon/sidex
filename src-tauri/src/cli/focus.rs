use tauri::{AppHandle, Manager, RunEvent};

/// A detached CLI child starts with a hidden main window. On GTK, `show()`
/// queues the visibility change, and focus requests before that are ignored.
pub(crate) fn on_event(app: &AppHandle, event: &RunEvent, pending: &mut bool) {
    if !*pending || !matches!(event, RunEvent::MainEventsCleared) {
        return;
    }
    // Only a still-hidden window needs another event. Never take focus back
    // after a denied request or after the original window has gone away.
    *pending = false;
    if let Some(window) = app.get_webview_window("main") {
        match window.is_visible() {
            Ok(false) => *pending = true,
            Ok(true) => {
                let _ = window.set_focus();
            }
            Err(_) => {}
        }
    }
}
