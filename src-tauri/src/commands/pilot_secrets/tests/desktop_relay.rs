//! Dedicated Linux test process. Only the window runtime and stdio transport
//! are artificial. The disposable Secret Service outlives each process.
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
    let app = mock_builder()
        .manage(managed)
        .manage(state_manager::StateManager::initialize(&root.join("data")).unwrap())
        .invoke_handler(tauri::generate_handler![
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
