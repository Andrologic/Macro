//! Commands that need a native navigation stack. A URL list cannot restore form
//! state, POST navigations, redirects, or same-document history entries.
use super::{allowed_url, browser_view, check_main};
use serde::{Deserialize, Serialize};
use tauri::{webview::PlatformWebview, Manager, Url, Webview};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Navigation {
    Status,
    Back,
    Forward,
    Stop,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct History {
    url: Option<Url>,
    can_go_back: bool,
    can_go_forward: bool,
}

#[cfg(target_os = "linux")]
fn navigate(native: PlatformWebview, action: Navigation) -> Result<(bool, bool), String> {
    use webkit2gtk::WebViewExt;
    let view = native.inner();
    match action {
        Navigation::Back => view.go_back(),
        Navigation::Forward => view.go_forward(),
        Navigation::Stop => view.stop_loading(),
        Navigation::Status => {}
    }
    Ok((view.can_go_back(), view.can_go_forward()))
}

#[cfg(target_os = "macos")]
fn navigate(native: PlatformWebview, action: Navigation) -> Result<(bool, bool), String> {
    // SAFETY: with_webview supplies a live WKWebView on the main thread.
    unsafe {
        let view = &*native.inner().cast::<objc2_web_kit::WKWebView>();
        match action {
            Navigation::Back => {
                view.goBack();
            }
            Navigation::Forward => {
                view.goForward();
            }
            Navigation::Stop => view.stopLoading(),
            Navigation::Status => {}
        }
        Ok((view.canGoBack(), view.canGoForward()))
    }
}

#[cfg(windows)]
fn navigate(native: PlatformWebview, action: Navigation) -> Result<(bool, bool), String> {
    // SAFETY: the controller belongs to this UI thread. Both BOOL outputs are
    // owned here and stay alive for the duration of their synchronous calls.
    unsafe {
        let view = native
            .controller()
            .CoreWebView2()
            .map_err(|e| e.to_string())?;
        match action {
            Navigation::Back => view.GoBack(),
            Navigation::Forward => view.GoForward(),
            Navigation::Stop => view.Stop(),
            Navigation::Status => Ok(()),
        }
        .map_err(|e| e.to_string())?;
        let mut back = Default::default();
        let mut forward = Default::default();
        view.CanGoBack(&mut back).map_err(|e| e.to_string())?;
        view.CanGoForward(&mut forward).map_err(|e| e.to_string())?;
        Ok((back.as_bool(), forward.as_bool()))
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn navigate(_: PlatformWebview, _: Navigation) -> Result<(bool, bool), String> {
    Err("Native navigation unavailable".into())
}

#[tauri::command]
pub(crate) async fn operate_browser_navigate(
    caller: Webview,
    label: String,
    action: Navigation,
) -> Result<History, String> {
    let view = browser_view(&caller, &label)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |native| {
        let _ = tx.send(navigate(native, action));
    })
    .map_err(|e| e.to_string())?;
    let (can_go_back, can_go_forward) = super::receive(rx).await??;
    let url = view.url().ok().filter(|url| {
        allowed_url(url, caller.url().ok().as_ref())
            && allowed_url(url, caller.config().build.dev_url.as_ref())
    });
    Ok(History {
        url,
        can_go_back,
        can_go_forward,
    })
}

#[tauri::command]
pub(crate) async fn operate_browser_find(
    caller: Webview,
    label: String,
    query: String,
    backwards: bool,
) -> Result<bool, String> {
    let view = browser_view(&caller, &label)?;
    if query.is_empty() || query.len() > 2048 || query.contains('\0') {
        return Err("Invalid search text".into());
    }
    let text = serde_json::to_string(&query).map_err(|e| e.to_string())?;
    let result = super::evaluate(
        &view,
        format!("window.find({text}, false, {backwards}, true, false, false, false)"),
    )
    .await?;
    serde_json::from_str(&result).map_err(|_| "Find unavailable".into())
}

#[tauri::command]
pub(crate) async fn operate_browser_open_chrome(caller: Webview, url: Url) -> Result<(), String> {
    check_main(&caller)?;
    if !allowed_url(&url, caller.url().ok().as_ref())
        || !allowed_url(&url, caller.config().build.dev_url.as_ref())
    {
        return Err("This address cannot be opened in Operate".into());
    }
    // Never accept a program name, command line or profile directory from IPC.
    #[cfg(target_os = "macos")]
    let names = ["Google Chrome"];
    #[cfg(windows)]
    let names = ["chrome.exe"];
    #[cfg(not(any(target_os = "macos", windows)))]
    let names = ["google-chrome", "google-chrome-stable"];
    for name in names {
        if tauri_plugin_opener::open_url(url.as_str(), Some(name)).is_ok() {
            return Ok(());
        }
    }
    Err("Chrome unavailable".into())
}
