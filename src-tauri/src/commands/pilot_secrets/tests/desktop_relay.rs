//! Dedicated Linux test process. The parent uses pipes to drive MockRuntime
//! or a WebKit window on a private virtual display. The disposable Secret Service outlives each process.
use super::super::{Manager, SystemVault, MANAGER};
use crate::{commands, db, state_manager};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::sync::Arc;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};

#[test]
#[ignore = "run dev/macro-server/relay/desktop-native.sh with a private D-Bus session"]
fn native_transport() {
    let root = std::path::PathBuf::from(std::env::var_os("MACRO_DESKTOP_TEST_ROOT").unwrap());
    assert!(root.starts_with(std::env::var_os("HOME").unwrap()));
    assert!(std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some());
    assert!(MANAGER
        .set(Arc::new(Manager::new(SystemVault::new(
            "macro.desktop.relay.test".into(),
        ))))
        .is_ok());
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let pool = runtime
        .block_on(db::create_pool(&root.join("desktop.db")))
        .unwrap();
    let managed = commands::DbPool::default();
    runtime.block_on(managed.set_ready(pool.clone())).unwrap();
    let state = state_manager::StateManager::initialize(&root.join("data")).unwrap();
    if std::env::var_os("MACRO_TEST_XVFB").is_some() {
        let app = configure(tauri::Builder::default().any_thread(), managed, state)
            .build(mock_context(TestPage))
            .unwrap();
        let _window = tauri::WebviewWindowBuilder::new(&app, "desktop", Default::default())
            .build()
            .unwrap();
        assert_eq!(app.run_return(|_, _| {}), 0);
        runtime.block_on(pool.close());
        return;
    }
    let app = configure(mock_builder(), managed, state)
        .build(mock_context(noop_assets()))
        .unwrap();
    let window = tauri::WebviewWindowBuilder::new(&app, "desktop", Default::default())
        .build()
        .unwrap();
    for line in std::io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let reply = get_ipc_response(
            &window,
            tauri::webview::InvokeRequest {
                cmd: request["command"].as_str().unwrap().into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: InvokeBody::Json(request["args"].clone()),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        );
        let result = match reply {
            Ok(body) => json!({"value":body.deserialize::<Value>().unwrap()}),
            Err(error) => json!({"error":error}),
        };
        println!("MACRO_DESKTOP:{result}");
        std::io::stdout().flush().unwrap();
    }
    runtime.block_on(pool.close());
}

// A minimal local document drives real WebKit IPC. No external URL, frontend
// build or access to the user's graphical session is needed.
struct TestPage;
impl tauri::Assets<tauri::Wry> for TestPage {
    fn get(&self, _: &tauri::utils::assets::AssetKey) -> Option<std::borrow::Cow<'_, [u8]>> {
        Some(std::borrow::Cow::Borrowed(
            br#"<!doctype html><title>Macro IPC</title>
<script>
(async () => {
  const { invoke } = window.__TAURI_INTERNALS__;
  let reply = null;
  while (true) {
    const request = await invoke('next_request', { reply });
    if (!request) return;
    try { reply = { value: await invoke(request.command, request.args) }; }
    catch (error) { reply = { error }; }
  }
})();
</script>"#,
        ))
    }

    fn iter(&self) -> Box<tauri::utils::assets::AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(
        &self,
        _: &tauri::utils::assets::AssetKey,
    ) -> Box<dyn Iterator<Item = tauri::utils::assets::CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

#[tauri::command]
async fn next_request<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    reply: Option<Value>,
) -> Option<Value> {
    if let Some(result) = reply {
        println!("MACRO_DESKTOP:{result}");
        std::io::stdout().flush().unwrap();
    }
    tokio::task::spawn_blocking(move || {
        let mut line = String::new();
        if std::io::stdin().read_line(&mut line).unwrap() == 0 {
            app.exit(0);
            return None;
        }
        Some(serde_json::from_str(&line).unwrap())
    })
    .await
    .unwrap()
}

fn configure<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    managed: commands::DbPool,
    state: state_manager::StateManager,
) -> tauri::Builder<R> {
    builder
        .manage(managed)
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            next_request,
            state_manager::state_get_snapshot,
            state_manager::state_set_value,
            commands::db_get_app_setting,
            commands::db_compare_and_swap_app_setting,
            commands::pilot_secrets::pilot_vault_activate,
            commands::pilot_secrets::pilot_vault_invalidate,
            commands::pilot_secrets::pilot_secret_read,
            commands::pilot_secrets::pilot_secret_write,
            commands::pilot_secrets::pilot_secret_delete,
            commands::pilot_secrets::server::macro_server_device_key,
            commands::pilot_secrets::server::macro_server_seal,
            commands::pilot_secrets::server::macro_server_open,
        ])
}
