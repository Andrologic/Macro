//! A detached tab keeps its original, unprivileged Webview. Only the native
//! parent changes. The main view still owns the tab and its navigation bar.
use super::{browser_view, BrowserEvent};
use tauri::{
    window::WindowBuilder, AppHandle, Emitter, Manager, Runtime, Url, Webview, Window, WindowEvent,
};
use uuid::Uuid;

const PREFIX: &str = "operate-window-";

pub(crate) fn is_detached(label: &str) -> bool {
    label
        .strip_prefix(PREFIX)
        .is_some_and(|id| Uuid::parse_str(id).is_ok())
}

pub(crate) fn close_all<R: Runtime>(app: &AppHandle<R>) {
    for (label, window) in app.windows() {
        if is_detached(&label) {
            let _ = window.destroy();
        }
    }
}

fn caption(url: &Url) -> String {
    format!("{} · Macro", url.origin().ascii_serialization())
}

pub(super) fn update_title(view: &Webview, url: &Url) {
    let parent = view.window();
    if is_detached(parent.label()) {
        let _ = parent.set_title(&caption(url));
    }
}

pub(super) fn attach(view: &Webview, main: &Window) -> Result<(), String> {
    let parent = view.window();
    if !is_detached(parent.label()) {
        return Ok(());
    }
    view.hide().map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "linux"))]
    view.set_auto_resize(false).map_err(|e| e.to_string())?;
    view.reparent(main).map_err(|e| e.to_string())?;
    parent.destroy().map_err(|e| e.to_string())
}

fn fill(view: &Webview, window: &Window) -> Result<(), String> {
    #[cfg(not(target_os = "linux"))]
    {
        view.set_bounds(tauri::Rect {
            position: tauri::PhysicalPosition::new(0, 0).into(),
            size: window.inner_size().map_err(|e| e.to_string())?.into(),
        })
        .map_err(|e| e.to_string())?;
        view.set_auto_resize(true).map_err(|e| e.to_string())?;
    }
    view.show().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

pub(super) fn detach(view: &Webview, main: &Window, id: Uuid) -> Result<(), String> {
    let label = format!("{PREFIX}{id}");
    if view.window().label() == label {
        return Ok(());
    }
    attach(view, main)?;
    let url = view.url().map_err(|e| e.to_string())?;
    let window = WindowBuilder::new(view.app_handle(), label)
        .title(caption(&url))
        .inner_size(1024., 720.)
        .min_inner_size(300., 200.)
        .center()
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    let app = view.app_handle().clone();
    let tab = view.label().to_owned();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if app.get_webview("main").is_some() && app.get_webview(&tab).is_some() {
                api.prevent_close();
                // Reattach via the tab's serial queue. In particular, never
                // dispatch a synchronous reparent from the close callback.
                let _ = app.emit_to("main", &tab, BrowserEvent::Attach { id });
            }
        }
    });
    let present = view
        .hide()
        .and_then(|_| view.reparent(&window))
        .map_err(|e| e.to_string())
        .and_then(|_| fill(view, &window));
    if let Err(error) = present {
        if view.window().label() == window.label() {
            attach(view, main)?;
        } else {
            let _ = window.destroy();
        }
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn operate_browser_focus(caller: Webview, label: String) -> Result<(), String> {
    let view = browser_view(&caller, &label)?;
    let parent = view.window();
    if !is_detached(parent.label()) {
        return Err("Browser is not detached".into());
    }
    parent.unminimize().map_err(|e| e.to_string())?;
    parent.set_focus().map_err(|e| e.to_string())?;
    view.set_focus().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_auxiliary_native_windows_match_and_titles_show_only_the_origin() {
        assert!(!is_detached("main"));
        assert!(!is_detached("operate-window-main"));
        assert!(!is_detached(&format!("operate-browser-{}", Uuid::new_v4())));
        assert!(is_detached(&format!("{PREFIX}{}", Uuid::new_v4())));
        let url = "https://example.test:8443/path?q=example#part"
            .parse()
            .unwrap();
        assert_eq!(caption(&url), "https://example.test:8443 · Macro");
    }
}
