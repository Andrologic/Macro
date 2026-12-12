use serde::Deserialize;
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl,
};

const PREFIX: &str = "operate-browser-";

pub(crate) fn is_browser_view(label: &str) -> bool {
    label.starts_with(PREFIX)
}

fn check_caller(caller: &Webview, label: &str) -> Result<(), String> {
    if caller.label() != "main"
        || !label
            .strip_prefix(PREFIX)
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
    {
        return Err("Invalid Operate browser view".into());
    }
    Ok(())
}

fn allowed_url(url: &Url, app_url: Option<&Url>) -> bool {
    use url::Host;
    let remote_host = match url.host() {
        Some(Host::Domain(domain)) => !domain.trim_end_matches('.').ends_with(".localhost"),
        Some(Host::Ipv4(_)) | Some(Host::Ipv6(_)) => true,
        None => false,
    };
    let loopback = match url.host() {
        Some(Host::Domain("localhost")) => true,
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        _ => false,
    };
    remote_host
        && (url.scheme() == "https" || (url.scheme() == "http" && loopback))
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

#[tauri::command]
pub(crate) async fn operate_browser_sync(
    app: AppHandle,
    caller: Webview,
    label: String,
    bounds: Option<BrowserBounds>,
    url: Option<Url>,
    reload: bool,
) -> Result<(), String> {
    check_caller(&caller, &label)?;
    let existing = app.get_webview(&label);
    let Some(bounds) = bounds else {
        return existing.map_or(Ok(()), |view| {
            view.hide().map_err(|error| error.to_string())
        });
    };
    let bounds = bounds.rect()?;
    let app_url = caller.url().ok();
    let app_origin = app.config().build.dev_url.clone();
    if url.as_ref().is_some_and(|url| {
        !allowed_url(url, app_url.as_ref()) || !allowed_url(url, app_origin.as_ref())
    }) {
        return Err("This address cannot be opened in Operate".into());
    }

    if let Some(view) = existing {
        if reload {
            view.reload().map_err(|error| error.to_string())?;
        } else if let Some(url) = url {
            view.navigate(url).map_err(|error| error.to_string())?;
        }
        view.set_bounds(bounds).map_err(|error| error.to_string())?;
        return view.show().map_err(|error| error.to_string());
    }

    let Some(url) = url else { return Ok(()) };
    let browser = WebviewBuilder::new(label.clone(), WebviewUrl::External(url))
        .focused(false)
        .incognito(true)
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            allowed_url(url, app_url.as_ref()) && allowed_url(url, app_origin.as_ref())
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_page_load(move |view, event| {
            if event.event() == PageLoadEvent::Finished {
                let _ = view.emit_to("main", &label, event.url().as_str());
            }
        });
    caller
        .window()
        .add_child(browser, bounds.position, bounds.size)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn operate_browser_close(
    app: AppHandle,
    caller: Webview,
    label: String,
) -> Result<(), String> {
    check_caller(&caller, &label)?;
    app.get_webview(&label).map_or(Ok(()), |view| {
        view.close().map_err(|error| error.to_string())
    })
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
    fn limits_browser_navigation_to_web_pages_and_local_previews() {
        let app_url = Url::parse("http://localhost:1422").unwrap();
        for (address, allowed) in [
            ("https://example.com", true),
            ("http://127.0.0.1:4173", true),
            ("http://[::1]:4173", true),
            ("http://localhost:1422/settings", false),
            ("http://example.com", false),
            ("https://tauri.localhost./", false),
            ("https://user@example.com", false),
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
