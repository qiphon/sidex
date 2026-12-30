// Exercise the production event handler with a window whose show() is asynchronous.
extern crate self as tauri;
use std::cell::Cell;

#[path = "../../src-tauri/src/cli/focus.rs"]
mod focus;

pub enum RunEvent {
    Ready,
    MainEventsCleared,
}

#[derive(Default)]
pub struct AppHandle {
    visible: Cell<Option<bool>>,
    requests: Cell<usize>,
}

pub trait Manager {
    fn get_webview_window(&self, label: &str) -> Option<&Self>;
}

impl Manager for AppHandle {
    fn get_webview_window(&self, label: &str) -> Option<&Self> {
        assert_eq!(label, "main");
        Some(self)
    }
}

impl AppHandle {
    fn is_visible(&self) -> Result<bool, &'static str> {
        self.visible.get().ok_or("window closed")
    }

    fn set_focus(&self) -> Result<(), ()> {
        assert_eq!(self.visible.get(), Some(true));
        self.requests.set(self.requests.get() + 1);
        // A denied request must not cause the app to fight subsequent user focus changes.
        Err(())
    }
}

#[test]
fn cli_waits_for_visibility_then_requests_focus_once() {
    let app = AppHandle::default();
    app.visible.set(Some(false));
    let mut pending = true;
    focus::on_event(&app, &RunEvent::Ready, &mut pending);
    focus::on_event(&app, &RunEvent::MainEventsCleared, &mut pending);
    assert_eq!(app.requests.get(), 0);
    app.visible.set(Some(true));
    focus::on_event(&app, &RunEvent::MainEventsCleared, &mut pending);
    assert_eq!(app.requests.get(), 1);
    focus::on_event(&app, &RunEvent::MainEventsCleared, &mut pending);
    assert_eq!(app.requests.get(), 1);
}

#[test]
fn ordinary_gui_startup_does_not_request_cli_focus() {
    let app = AppHandle::default();
    app.visible.set(Some(true));
    let mut pending = false;
    focus::on_event(&app, &RunEvent::MainEventsCleared, &mut pending);
    assert_eq!(app.requests.get(), 0);
}

#[test]
fn a_window_lost_during_startup_cannot_take_focus_later() {
    let app = AppHandle::default();
    let mut pending = true;
    focus::on_event(&app, &RunEvent::MainEventsCleared, &mut pending);
    app.visible.set(Some(true));
    focus::on_event(&app, &RunEvent::MainEventsCleared, &mut pending);
    assert_eq!(app.requests.get(), 0);
}
