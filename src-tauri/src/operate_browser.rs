pub(crate) mod chrome;
#[cfg(all(test, target_os = "linux"))]
mod desktop_test;
pub(crate) mod detached;
#[cfg(target_os = "linux")]
mod gtk_layout;
pub(crate) mod navigation;
pub(crate) mod preview;
pub(crate) mod profiles;

use serde::{Deserialize, Serialize};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl,
};

const PREFIX: &str = "operate-browser-";

pub(crate) fn is_browser_view(label: &str) -> bool {
    label.starts_with(PREFIX)
}

// The tab registry lives in the main document. A real reload discards that
// registry, unlike a task switch or a collapsed workspace.
pub(crate) fn on_page_load<R: tauri::Runtime>(view: &Webview<R>, event: PageLoadEvent) {
    if view.label() == "main" && event == PageLoadEvent::Started {
        if let Some(link) = view.try_state::<chrome::ChromeLink>() {
            link.disconnect();
        }
        if let Some(review) = view.try_state::<preview::recording::Review>() {
            review.clear();
        }
        for (label, tab) in view.webviews() {
            if is_browser_view(&label) {
                if let Some(previews) = view.try_state::<preview::Previews>() {
                    previews.hide(&label);
                }
                if tab.close().is_ok() {
                    if let Some(profiles) = view.try_state::<profiles::Profiles>() {
                        profiles.forget(&label);
                    }
                }
            }
        }
        detached::close_all(view.app_handle());
    }
}

fn check_caller(caller: &Webview, label: &str) -> Result<(), String> {
    check_main(caller)?;
    if !label
        .strip_prefix(PREFIX)
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
    {
        return Err("Invalid Operate browser view".into());
    }
    Ok(())
}

fn check_main(caller: &Webview) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("Only the main view can manage browser tabs".into());
    }
    Ok(())
}

fn browser_view(caller: &Webview, label: &str) -> Result<Webview, String> {
    check_caller(caller, label)?;
    caller
        .get_webview(label)
        .ok_or_else(|| "Browser tab closed".into())
}

async fn receive<T>(rx: tokio::sync::oneshot::Receiver<T>) -> Result<T, String> {
    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "Browser did not respond")?
        .map_err(|_| "Browser tab closed".into())
}

async fn evaluate(view: &Webview, script: String) -> Result<String, String> {
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    view.eval_with_callback(script, move |result| {
        let _ = tx.try_send(result);
    })
    .map_err(|error| error.to_string())?;
    tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
        .await
        .map_err(|_| "Browser did not respond")?
        .ok_or_else(|| "Browser tab closed".into())
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum BrowserEvent {
    Attach { id: uuid::Uuid },
    Started { url: Url },
    Finished { url: Url },
    Title { title: String },
    Popup { url: Url },
    Blocked,
    Download,
}

fn checked_zoom(zoom: Option<f64>) -> Result<Option<f64>, String> {
    if zoom.is_some_and(|value| !(0.1..=4.0).contains(&value)) {
        return Err("Invalid browser zoom".into());
    }
    Ok(zoom)
}

fn local_preview(url: &Url) -> bool {
    use url::Host;
    match url.host() {
        Some(Host::Domain("localhost")) => true,
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        _ => false,
    }
}

fn allowed_url(url: &Url, app_url: Option<&Url>) -> bool {
    use url::Host;
    let remote_host = match url.host() {
        Some(Host::Domain(domain)) => !domain.trim_end_matches('.').ends_with(".localhost"),
        Some(Host::Ipv4(_)) | Some(Host::Ipv6(_)) => true,
        None => false,
    };
    remote_host
        && (url.scheme() == "https" || (url.scheme() == "http" && local_preview(url)))
        && url.username().is_empty()
        && url.password().is_none()
        && app_url.is_none_or(|app| url.origin() != app.origin())
}

#[derive(Deserialize)]
pub(crate) struct BrowserBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl BrowserBounds {
    fn rect(self) -> Result<Rect, String> {
        if ![self.x, self.y, self.width, self.height]
            .iter()
            .all(|value| value.is_finite())
            || self.x < 0.0
            || self.y < 0.0
            || self.width <= 0.0
            || self.height <= 0.0
        {
            return Err("Invalid Operate browser bounds".into());
        }
        Ok(Rect {
            position: LogicalPosition::new(self.x, self.y).into(),
            size: LogicalSize::new(self.width, self.height).into(),
        })
    }
}

async fn place(view: &Webview, bounds: Rect) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    gtk_layout::place(view, bounds).await?;
    #[cfg(not(target_os = "linux"))]
    view.set_bounds(bounds).map_err(|error| error.to_string())?;
    view.show().map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn operate_browser_sync(
    app: AppHandle,
    caller: Webview,
    label: String,
    bounds: Option<BrowserBounds>,
    url: Option<Url>,
    reload: bool,
    zoom: Option<f64>,
    profile: Option<uuid::Uuid>,
    detached: Option<uuid::Uuid>,
) -> Result<(), String> {
    check_caller(&caller, &label)?;
    let existing = app.get_webview(&label);
    let previews = app.state::<preview::Previews>();
    if detached.is_some() && bounds.is_some() {
        return Err("Choose one browser surface".into());
    }
    if bounds.is_none() && detached.is_none() {
        previews.hide(&label);
        return existing.map_or(Ok(()), |view| {
            detached::attach(&view, &caller.window())?;
            view.hide().map_err(|error| error.to_string())
        });
    }
    let bounds = bounds.map(BrowserBounds::rect).transpose()?;
    let zoom = checked_zoom(zoom)?;
    let app_url = caller.url().ok();
    let app_origin = app.config().build.dev_url.clone();
    if url.as_ref().is_some_and(|url| {
        !allowed_url(url, app_url.as_ref()) || !allowed_url(url, app_origin.as_ref())
    }) {
        return Err("This address cannot be opened in Operate".into());
    }

    let profiles = app.state::<profiles::Profiles>();
    if let Some(view) = existing {
        profiles.check(&label, profile)?;
        if detached.is_some() {
            previews.hide(&label);
        }
        if let Some(zoom) = zoom {
            view.set_zoom(zoom).map_err(|error| error.to_string())?;
        }
        if reload || url.is_some() {
            previews.navigate(&label);
        }
        if reload {
            view.reload().map_err(|error| error.to_string())?;
        } else if let Some(url) = url {
            view.navigate(url).map_err(|error| error.to_string())?;
        }
        if let Some(id) = detached {
            return detached::detach(&view, &caller.window(), id);
        }
        detached::attach(&view, &caller.window())?;
        place(&view, bounds.ok_or("Missing browser bounds")?).await?;
        previews.show(&label);
        return Ok(());
    }

    let bounds = bounds.ok_or("Open a page before detaching")?;
    let Some(url) = url else { return Ok(()) };
    let allowed = move |url: &Url| {
        allowed_url(url, app_url.as_ref()) && allowed_url(url, app_origin.as_ref())
    };
    let popup_allowed = allowed.clone();
    let notify = {
        let app = app.clone();
        let label = label.clone();
        move |event| {
            let _ = app.emit_to("main", &label, event);
        }
    };
    let popup = notify.clone();
    let browser = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .focused(false)
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            let ok = allowed(url);
            if !ok {
                notify(BrowserEvent::Blocked);
            }
            ok
        })
        .on_new_window(move |url, _| {
            popup(if popup_allowed(&url) {
                BrowserEvent::Popup { url }
            } else {
                BrowserEvent::Blocked
            });
            NewWindowResponse::Deny
        })
        .on_download(|view, event| {
            if matches!(event, DownloadEvent::Requested { .. }) {
                let _ = view.emit_to("main", view.label(), BrowserEvent::Download);
            }
            false
        })
        .on_document_title_changed(|view, title| {
            let title = title
                .chars()
                .filter(|c| !c.is_control())
                .take(160)
                .collect();
            let _ = view.emit_to("main", view.label(), BrowserEvent::Title { title });
        })
        .on_page_load(|view, event| {
            let url = event.url().clone();
            detached::update_title(&view, &url);
            let page = match event.event() {
                PageLoadEvent::Started => {
                    view.state::<preview::Previews>().navigate(view.label());
                    BrowserEvent::Started { url }
                }
                PageLoadEvent::Finished => BrowserEvent::Finished { url },
            };
            let _ = view.emit_to("main", view.label(), page);
        });
    #[cfg(target_os = "linux")]
    gtk_layout::prepare(&caller).await?;
    let browser = profiles.configure(&app, &label, profile, browser).await?;
    let view = caller
        .window()
        .add_child(browser, bounds.position, bounds.size)
        .map_err(|error| {
            profiles.forget(&label);
            error.to_string()
        })?;
    let show = async {
        if let Some(zoom) = zoom {
            view.set_zoom(zoom).map_err(|error| error.to_string())?;
        }
        place(&view, bounds).await
    };
    if let Err(error) = show.await {
        if view.close().is_ok() {
            profiles.forget(&label);
        }
        return Err(error);
    }
    previews.show(view.label());
    Ok(())
}

#[tauri::command]
pub(crate) async fn operate_browser_close(
    app: AppHandle,
    caller: Webview,
    label: String,
) -> Result<(), String> {
    check_caller(&caller, &label)?;
    app.state::<preview::Previews>().hide(&label);
    if let Some(view) = app.get_webview(&label) {
        let parent = view.window();
        view.close().map_err(|error| error.to_string())?;
        if detached::is_detached(parent.label()) {
            let _ = parent.destroy();
        }
    }
    app.state::<profiles::Profiles>().forget(&label);
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::commands::{chat_admission, terminal, DbPool};
    use crate::db::chat_admission::runtime::ChatAdmissionRuntime;
    use serde_json::{json, Value};
    use tauri::test::{self, MockRuntime};

    pub(crate) fn add_tab(main: &Webview<MockRuntime>) -> Webview<MockRuntime> {
        main.window()
            .add_child(
                WebviewBuilder::new(
                    format!("{PREFIX}{}", uuid::Uuid::new_v4()),
                    WebviewUrl::External("https://example.com/".parse().unwrap()),
                )
                .incognito(true),
                LogicalPosition::new(0, 0),
                LogicalSize::new(400, 300),
            )
            .unwrap()
    }

    fn invoke(
        view: &impl AsRef<Webview<MockRuntime>>,
        cmd: &str,
        body: Value,
    ) -> Result<Value, Value> {
        test::get_ipc_response(
            view,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: if cfg!(any(windows, target_os = "android")) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: test::INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize().unwrap())
    }

    #[test]
    fn main_commands_work_with_visible_and_hidden_tabs_but_tabs_cannot_invoke_them() {
        let dir = tempfile::tempdir().unwrap();
        let app = test::mock_builder()
            .manage(crate::WorkspaceMetadataRoot(Default::default()))
            .manage(crate::git::GitState::default())
            .manage(terminal::TerminalSessionStore::default())
            .manage(crate::ai::AiState::default())
            .manage(ChatAdmissionRuntime::default())
            .invoke_handler(crate::local_backup::guard_profile_commands(
                tauri::generate_handler![
                    crate::window_scale_factor,
                    crate::window_set_zoom,
                    terminal::terminal_create_session,
                ],
            ))
            .build(test::mock_context(test::noop_assets()))
            .unwrap();
        let main = tauri::WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        let first = add_tab(main.as_ref());
        let second = add_tab(main.as_ref());
        first.hide().unwrap();
        assert_eq!(
            invoke(&main, "window_scale_factor", json!({})),
            Ok(json!(1.0))
        );
        invoke(&main, "window_set_zoom", json!({"scale": 1.25})).unwrap();
        second.hide().unwrap();
        let session = invoke(&main, "terminal_create_session", json!({"cwd": dir.path()})).unwrap();
        assert_eq!(session["status"], "idle");
        assert_eq!(
            invoke(&Box::new(first), "window_scale_factor", json!({})),
            Err(json!("Operate browser views have no Macro IPC access"))
        );
    }

    #[tokio::test]
    async fn only_reloading_the_main_view_retires_an_active_chat_turn() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::create_pool(&dir.path().join("chat.db"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversations(id,title,scope_mode,created_at,updated_at) VALUES('chat','Synthetic','Chat','t','t')")
            .execute(&pool).await.unwrap();
        let db = DbPool::default();
        db.set_ready(pool.clone()).await.unwrap();
        let app = test::mock_builder()
            .manage(db.clone())
            .manage(ChatAdmissionRuntime::default())
            .manage(crate::ai::AiState::default())
            .manage(crate::ai::admitted_http::AdmittedHttp::default())
            .invoke_handler(tauri::generate_handler![
                chat_admission::chat_admission_open_browser
            ])
            .build(test::mock_context(test::noop_assets()))
            .unwrap();
        let main = tauri::WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        let tab = add_tab(main.as_ref());
        invoke(
            &main,
            "chat_admission_open_browser",
            json!({"runtime":"original"}),
        )
        .unwrap();
        let runtime = app.state::<ChatAdmissionRuntime>();
        let turn = runtime
            .begin(db.clone(), "main", "original", "chat", "turn")
            .await
            .unwrap();
        let page = runtime.current_page("main");
        // MockRuntime does not emit page load events on navigation.
        chat_admission::on_page_load(&tab, PageLoadEvent::Started);
        chat_admission::on_page_load(&tab, PageLoadEvent::Finished);
        chat_admission::on_page_load(main.as_ref(), PageLoadEvent::Finished);
        assert_eq!(runtime.current_page("main"), page);
        assert!(runtime.parent("main", &turn, "chat").await.is_ok());

        chat_admission::on_page_load(main.as_ref(), PageLoadEvent::Started);
        assert_ne!(runtime.current_page("main"), page);
        assert!(runtime.parent("main", &turn, "chat").await.is_err());
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            runtime.open_browser(db, "main", "next"),
        )
        .await
        .unwrap()
        .unwrap();
        pool.close().await;
    }

    #[test]
    fn only_a_main_reload_releases_orphaned_browser_tabs() {
        let app = test::mock_builder()
            .build(test::mock_context(test::noop_assets()))
            .unwrap();
        let main = tauri::WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        let tab = add_tab(main.as_ref());
        on_page_load(&tab, PageLoadEvent::Started);
        on_page_load(main.as_ref(), PageLoadEvent::Finished);
        assert!(app.get_webview(tab.label()).is_some());
        on_page_load(main.as_ref(), PageLoadEvent::Started);
        assert!(app.get_webview(tab.label()).is_none());
        assert!(app.get_webview("main").is_some());
    }

    #[test]
    fn validates_zoom_before_changing_a_view() {
        assert_eq!(checked_zoom(None), Ok(None));
        assert_eq!(checked_zoom(Some(1.25)), Ok(Some(1.25)));
        for zoom in [0.0, -1.0, f64::NAN, f64::INFINITY, 4.1] {
            assert!(checked_zoom(Some(zoom)).is_err());
        }
    }

    #[test]
    fn limits_browser_navigation_to_web_pages_and_local_previews() {
        let app_url = Url::parse("http://localhost:1422").unwrap();
        for (address, allowed) in [
            ("https://example.com", true),
            ("http://127.0.0.1:4173", true),
            ("http://127.0.0.2:4173", true),
            ("http://[::1]:4173", true),
            ("http://localhost:1422/settings", false),
            ("http://example.com", false),
            ("https://tauri.localhost./", false),
            ("https://user@example.com", false),
            ("https://user:pass@example.com", false),
            ("https://example.localhost", false),
            ("javascript:alert(1)", false),
            ("file:///tmp/preview.html", false),
        ] {
            assert_eq!(
                allowed_url(&Url::parse(address).unwrap(), Some(&app_url)),
                allowed,
                "{address}"
            );
        }
    }
}
