mod agsdl_host_action_approval030;
mod agsdl_host_codex_adapter;
mod agsdl_host_qualification030;
mod agsdl_host_start_adapter030;
#[cfg(any(test, all(debug_assertions, feature = "browser-runtime-debug")))]
mod browser_runtime_port;
// AppKit's standard Quit item and Dock Quit call terminate:, bypassing
// Tauri CloseRequested. Cancel that termination and request the same guarded
// window close as the title bar. Approved exits use AppHandle::exit directly.
#[cfg(target_os = "macos")]
mod native_quit_consent {
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{msg_send, sel};
    use objc2_app_kit::NSApplication;
    use objc2_foundation::MainThreadMarker;
    use std::sync::OnceLock;
    use tauri::Manager;

    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

    extern "C" fn should_terminate(_: *mut AnyObject, _: Sel, _: *mut AnyObject) -> usize {
        let phase = crate::app_shutdown::Phase::begin("appkit_quit_request");
        if let Some(app) = APP.get() {
            if let Some(window) = app.get_window("main") {
                if let Err(error) = window.close() {
                    tracing::error!(%error, "Failed to request guarded application close");
                }
            }
        }
        phase.finish(true);
        0 // NSTerminateCancel: the frontend will explicitly exit after flushing.
    }

    pub fn install(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
        let mtm = MainThreadMarker::new().ok_or("Quit consent requires the main thread")?;
        let application = NSApplication::sharedApplication(mtm);
        let delegate: *mut AnyObject = unsafe { msg_send![&application, delegate] };
        let delegate = unsafe { delegate.as_ref() }.ok_or("Missing application delegate")?;
        APP.set(app.clone())
            .map_err(|_| "Quit consent already installed")?;
        install_on_delegate_class(delegate.class())
    }

    fn install_on_delegate_class(class: &AnyClass) -> Result<(), Box<dyn std::error::Error>> {
        unsafe extern "C" {
            fn class_addMethod(
                cls: *const AnyClass,
                name: Sel,
                imp: Imp,
                types: *const std::ffi::c_char,
            ) -> bool;
        }
        // NSUInteger return and two Objective-C objects, on supported 64-bit macOS.
        let implementation: Imp = unsafe {
            std::mem::transmute(
                should_terminate as extern "C" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize,
            )
        };
        let installed = unsafe {
            class_addMethod(
                class,
                sel!(applicationShouldTerminate:),
                implementation,
                c"Q@:@".as_ptr(),
            )
        };
        if !installed {
            return Err("Could not install application quit consent".into());
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use objc2::rc::Retained;
        use objc2::runtime::ClassBuilder;
        use objc2::ClassType;
        use objc2_foundation::NSObject;

        #[test]
        fn synthetic_delegate_cancels_native_termination_and_rejects_duplicate_installation() {
            let class = ClassBuilder::new(c"MacroSyntheticQuitDelegate", NSObject::class())
                .unwrap()
                .register();
            install_on_delegate_class(class).unwrap();
            let delegate: Retained<NSObject> = unsafe { msg_send![class, new] };
            let response: usize = unsafe {
                msg_send![&delegate, applicationShouldTerminate: std::ptr::null_mut::<AnyObject>()]
            };
            assert_eq!(
                response, 0,
                "native termination must wait for the frontend protocol"
            );
            assert!(install_on_delegate_class(class).is_err());
        }
    }
}

pub(crate) mod agsdl_content;
mod agsdl_host;
mod agsdl_host_capture;
mod agsdl_host_catalogue;
mod agsdl_host_claude;
mod agsdl_host_codex;
mod agsdl_host_flow030;
mod agsdl_host_projection030;
mod agsdl_host_tasks;
mod agsdl_host_tools;
mod agsdl_host_work_admission030;
mod agsdl_intent_coordinator;
pub(crate) mod agsdl_permissions;
mod agsdl_runtime_adapter;
mod app_quit_state;
mod app_shutdown;
mod app_updates;
mod architect_launch;
pub mod architect_library;
// The editor parity suite exercises Argentic internals at the Cargo-locked revision.
#[cfg(all(test, argentic_editor_parity))]
mod argentic_clock_conformance030_tests;
#[cfg(all(test, argentic_editor_parity))]
mod argentic_compile_conformance030_tests;
#[cfg(all(test, argentic_editor_parity))]
include!(concat!(env!("OUT_DIR"), "/argentic_editor_core.rs"));
#[cfg(all(test, argentic_editor_parity))]
mod argentic_reader_conformance030_tests;
#[cfg(all(test, argentic_editor_parity))]
mod argentic_route_data_conformance030_tests;
#[cfg(all(test, argentic_editor_parity))]
mod argentic_routes_conformance030_tests;
#[cfg(all(test, argentic_editor_parity))]
mod argentic_runtime;
#[cfg(all(test, argentic_editor_parity))]
mod argentic_values_conformance030_tests;
#[cfg(all(test, argentic_editor_parity))]
mod argentic_work_conformance030_tests;
pub mod commands;
pub mod config;
pub mod core;
mod db;
#[cfg(feature = "performance-sqlite")]
#[doc(hidden)]
#[path = "../examples/performance-sqlite.rs"]
pub mod performance_sqlite;
/// Native file DTOs exposed for the checked IPC generator.
pub mod pilot_file_contracts {
    pub use crate::db::pilot_files::{
        PilotAttachmentMetadata, PilotFileAuthorizeInput, PilotFileBeginInput, PilotFileChunkInput,
        PilotFileGuard, PilotFileRead, PilotFileReadInput, PilotFileReceipt, PilotFileSource,
        PilotFileTransferInput, PilotInspectAttachmentsInput, PilotPrepareSendInput,
        PilotPreparedSend, PilotSendMarkInput, PilotSendReadInput, PilotSendReceipt,
    };
}
mod connect;
mod connect_resources;
mod dev_overrides;
mod diagnostics;
pub mod host_telemetry;
pub mod ipc_contracts;
pub mod legacy_agsdl_import;
mod local_backup;
#[cfg(target_os = "macos")]
mod macos_traffic_lights;
#[cfg(target_os = "macos")]
mod macos_window_menu;
mod operate_browser;
pub use operate_browser::chrome::host::run_operate_chrome_host;
mod secrets;
mod speech;
mod state_manager;

// Placeholder modules for critical manual implementation
pub mod fs;
pub mod git;

mod ai;
mod project_icon;
pub mod project_path;
mod tool_host;
pub mod workspace;

use ai::AiState;
use app_quit_state::AppQuitState;
use commands::DbPool;
use core::{
    apply_runtime_workspace, finalize_desktop_workspace_path, init_logging,
    init_process_environment, load_config,
};
use git::GitState;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
#[cfg(target_os = "macos")]
use tauri::utils::config::Color;
#[cfg(all(feature = "browser-runtime-debug", not(debug_assertions)))]
compile_error!("The browser-runtime-debug feature is only available in debug builds.");

#[cfg(all(debug_assertions, feature = "browser-runtime-debug"))]
use tauri::Listener;
use tauri::Manager;
#[cfg(target_os = "macos")]
use tauri::TitleBarStyle;
#[cfg(all(debug_assertions, feature = "browser-runtime-debug"))]
use tauri_remote_ui::{RemoteUi, RemoteUiConfig, RemoteUiExt};
use tokio::sync::RwLock;

pub type WorkspaceRoot = Arc<RwLock<std::path::PathBuf>>;

#[cfg(all(debug_assertions, feature = "browser-runtime-debug"))]
fn install_browser_runtime_event_relays(app: &tauri::AppHandle) {
    const EVENTS: &[&str] = &[
        "app-update://download-progress",
        "architect:cutover-progress",
        "ai:auth-success",
        "ai:auth-cancelled",
        "ai:auth-error",
        "ai:copilot-download-progress",
        "ai:copilot-download-complete",
        "ai:copilot-download-error",
        "ai:copilot-auth-progress",
        "ai:copilot-auth-complete",
        "ai:copilot-auth-cancelled",
        "ai:copilot-auth-error",
        "ai:timeline",
        "ai:stream",
        "ai:argentic-chat",
        "ai:tool-trace",
        "ai:tool-request",
        "ai:done",
        "ai:error",
        "config://changed",
        "config://invalid",
        "config://pending-sensitive-change",
        "config://restart-required",
        "fs:change",
        "terminal:output",
        "terminal:tab",
        "terminal:closed",
    ];

    let remote_ui = app.state::<Arc<RwLock<RemoteUi>>>().inner().clone();
    let (send, mut receive) =
        tokio::sync::mpsc::unbounded_channel::<(&'static str, serde_json::Value)>();
    // One writer preserves the order of stream chunks and their terminal event.
    tauri::async_runtime::spawn(async move {
        while let Some((event_name, payload)) = receive.recv().await {
            if let Err(error) = remote_ui.read().await.emit(event_name, payload).await {
                tracing::warn!(%error, %event_name, "Failed to relay debug browser event");
            }
        }
    });
    for &event_name in EVENTS {
        let send = send.clone();
        app.listen_any(event_name, move |event| {
            let payload = serde_json::from_str::<serde_json::Value>(event.payload())
                .unwrap_or_else(|_| serde_json::Value::String(event.payload().to_owned()));
            if send.send((event_name, payload)).is_err() {
                tracing::debug!(%event_name, "Debug browser event relay has stopped");
            }
        });
    }
}

fn shutdown_mcp_runtime(app_handle: &tauri::AppHandle) {
    let runtime = app_handle.state::<commands::mcp::McpRuntimeManager>();
    let result = block_on_mcp_shutdown(runtime.shutdown_all());
    if result.is_err() {
        tracing::warn!("MCP runtime shutdown exceeded its 12-second budget");
    }
}

// Construct the timer while polling inside Tauri's runtime, not on the native
// event-loop thread that invokes the exit callback.
fn block_on_mcp_shutdown(
    shutdown: impl std::future::Future<Output = ()>,
) -> Result<(), tokio::time::error::Elapsed> {
    tauri::async_runtime::block_on(async {
        tokio::time::timeout(std::time::Duration::from_secs(12), shutdown).await
    })
}

#[cfg(test)]
mod mcp_shutdown_tests {
    #[test]
    fn shutdown_can_start_from_a_thread_without_a_tokio_runtime() {
        assert!(tokio::runtime::Handle::try_current().is_err());
        let result = super::block_on_mcp_shutdown(async {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        });
        assert!(result.is_ok());
    }
}

#[derive(Clone)]
pub struct WorkspaceMetadataRoot(pub Arc<RwLock<std::path::PathBuf>>);

#[derive(Serialize)]
struct WindowSizePayload {
    width: u32,
    height: u32,
}

#[derive(Serialize)]
struct WindowPositionPayload {
    x: i32,
    y: i32,
}

const FRONTEND_LOG_MESSAGE_LIMIT: usize = 8_000;

fn truncate_for_frontend_log(value: &str, max_chars: usize) -> String {
    let mut truncated: String = value.chars().take(max_chars).collect();
    if value.chars().count() > max_chars {
        truncated.push_str("...");
    }
    truncated
}

fn normalize_frontend_log_level(level: &str) -> &'static str {
    match level.trim().to_ascii_lowercase().as_str() {
        "debug" => "debug",
        "info" => "info",
        "warn" | "warning" => "warn",
        "error" => "error",
        _ => "warn",
    }
}

fn normalize_frontend_log_scope(scope: &str) -> &'static str {
    match scope.trim() {
        "streaming_chat" => "streaming_chat",
        "frontend" => "frontend",
        _ => "unknown",
    }
}

fn safe_diagnostic_token(value: Option<&serde_json::Value>, max_len: usize) -> Option<&str> {
    let token = value?.as_str()?;
    if token.is_empty()
        || token.len() > max_len
        || !token
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "._:-".contains(character))
    {
        return None;
    }
    Some(token)
}

fn sanitize_streaming_chat_diagnostic(message: &str) -> String {
    let Ok(serde_json::Value::Object(fields)) = serde_json::from_str(message) else {
        return "event=invalid_diagnostic".to_string();
    };
    let Some(event) = safe_diagnostic_token(fields.get("event"), 64) else {
        return "event=invalid_diagnostic".to_string();
    };
    if event != "provider_request" && event != "provider_request_failed" {
        return "event=invalid_diagnostic".to_string();
    }

    let mut output = vec![format!("event={event}")];
    for key in ["request_id", "provider_type", "error_kind", "error_name"] {
        if let Some(value) = safe_diagnostic_token(fields.get(key), 120) {
            output.push(format!("{key}={value}"));
        }
    }
    for key in ["turn", "message_count", "tool_count", "status"] {
        if let Some(value) = fields.get(key).and_then(serde_json::Value::as_u64) {
            output.push(format!("{key}={value}"));
        }
    }
    if let Some(value) = fields
        .get("has_tool_history")
        .and_then(serde_json::Value::as_bool)
    {
        output.push(format!("has_tool_history={value}"));
    }
    output.join(" ")
}

fn sanitize_frontend_log_message(scope: &str, message: &str) -> String {
    if scope == "streaming_chat" {
        return sanitize_streaming_chat_diagnostic(message);
    }

    if scope == "frontend" {
        let kind = message
            .strip_prefix("[Frontend:")
            .and_then(|rest| rest.split_once(']'))
            .map(|(kind, _)| kind)
            .filter(|kind| {
                kind.chars()
                    .all(|character| character.is_ascii_alphanumeric())
            })
            .unwrap_or("unknown");
        return format!("[Frontend:{kind}] details_redacted=true");
    }

    "frontend diagnostic redacted".to_string()
}

// Command to show the main window explicitly from frontend
#[tauri::command]
async fn show_main_window(window: tauri::Window) -> Result<(), String> {
    let app_quit_state = window.state::<AppQuitState>();
    if app_quit_state.is_quitting() {
        tracing::info!(
            window = %window.label(),
            "Ignoring show_main_window because app quit is in progress"
        );
        return Ok(());
    }

    window.show().map_err(|error| error.to_string())
}

#[tauri::command]
async fn frontend_log(level: String, scope: String, message: String) -> Result<(), String> {
    let normalized_level = normalize_frontend_log_level(&level);
    let normalized_scope = normalize_frontend_log_scope(&scope);
    let normalized_message = sanitize_frontend_log_message(&normalized_scope, &message);

    match normalized_level {
        "debug" => tracing::debug!(
            scope = %normalized_scope,
            "{}",
            normalized_message
        ),
        "info" => tracing::info!(
            scope = %normalized_scope,
            "{}",
            normalized_message
        ),
        "error" => tracing::error!(
            scope = %normalized_scope,
            "{}",
            normalized_message
        ),
        _ => tracing::warn!(
            scope = %normalized_scope,
            "{}",
            normalized_message
        ),
    }

    Ok(())
}

#[tauri::command]
async fn window_close(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_maximize(window: tauri::Window) -> Result<(), String> {
    window.maximize().map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_unmaximize(window: tauri::Window) -> Result<(), String> {
    window.unmaximize().map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_toggle_maximize(window: tauri::Window) -> Result<(), String> {
    if window.is_maximized().map_err(|error| error.to_string())? {
        window.unmaximize().map_err(|error| error.to_string())
    } else {
        window.maximize().map_err(|error| error.to_string())
    }
}

#[tauri::command]
async fn window_is_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_set_size(window: tauri::Window, width: f64, height: f64) -> Result<(), String> {
    window
        .set_size(tauri::LogicalSize::new(width, height))
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_set_position(window: tauri::Window, x: f64, y: f64) -> Result<(), String> {
    window
        .set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_outer_size(window: tauri::Window) -> Result<WindowSizePayload, String> {
    let size = window.outer_size().map_err(|error| error.to_string())?;
    Ok(WindowSizePayload {
        width: size.width,
        height: size.height,
    })
}

#[tauri::command]
async fn window_outer_position(window: tauri::Window) -> Result<WindowPositionPayload, String> {
    let position = window.outer_position().map_err(|error| error.to_string())?;
    Ok(WindowPositionPayload {
        x: position.x,
        y: position.y,
    })
}

#[tauri::command]
async fn window_scale_factor<R: tauri::Runtime>(window: tauri::Window<R>) -> Result<f64, String> {
    window.scale_factor().map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_set_zoom<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    scale: f64,
) -> Result<(), String> {
    webview.set_zoom(scale).map_err(|error| error.to_string())
}

#[tauri::command]
async fn window_set_traffic_light_position(
    webview: tauri::Webview,
    x: f64,
    y: f64,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos_traffic_lights::set_traffic_light_position(webview, x, y).await
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (webview, x, y);
        Ok(())
    }
}

/// Dispatch the internal content helper before initializing Tauri.
pub fn initialize_agsdl_content_helper() -> std::io::Result<Option<i32>> {
    agsdl_content::file_helper::initialize()
}

/// Dedicated local QA entry; never exposed through IPC or release builds.
#[cfg(all(target_os = "macos", feature = "agsdl-content-qa", debug_assertions))]
pub async fn run_agsdl_content_qa(root: &std::path::Path) -> Result<(), String> {
    agsdl_content::qa::run(root).await
}

#[cfg(all(target_os = "macos", feature = "agsdl-content-qa", debug_assertions))]
pub async fn run_agsdl_content_cases(selection: &str) -> Result<String, String> {
    agsdl_content::qa::run_cases(selection).await
}

macro_rules! profile_handler {
    ($($commands:tt)*) => {
        local_backup::guard_profile_commands(tauri::generate_handler![$($commands)*])
    };
}

fn start_desktop_config_watcher<R: tauri::Runtime>(
    config_root: std::path::PathBuf,
    manager: config::ConfigManager,
    app: tauri::AppHandle<R>,
) -> Result<config::ConfigWatcherState, local_backup::ProfileRecovery> {
    local_backup::ProfileRecovery::startup_step(
        "Failed to initialize Macro configuration watcher",
        config::ConfigWatcher::start(config_root, manager, app),
    )
}

#[cfg(test)]
#[tokio::test]
async fn missing_config_watch_root_reports_startup_recovery() {
    use local_backup::ProfileRecoveryKind;

    let root = tempfile::tempdir().unwrap();
    let manager = config::ConfigManager::initialize(root.path().to_path_buf())
        .await
        .unwrap();
    let app = tauri::test::mock_app();
    let failure =
        start_desktop_config_watcher(root.path().join("missing"), manager, app.handle().clone())
            .err()
            .expect("missing watch root should block profile startup");

    assert_eq!(failure.kind, ProfileRecoveryKind::Startup);
    assert!(failure
        .diagnostics
        .starts_with("Failed to initialize Macro configuration watcher"));
}

fn initialize_desktop_profile(app: &tauri::App) -> Result<(), local_backup::ProfileRecovery> {
    use local_backup::ProfileRecovery;

    #[cfg(target_os = "macos")]
    {
        ProfileRecovery::startup_step(
            "Failed to install the macOS quit handler",
            native_quit_consent::install(app.handle()),
        )?;
        if let Some(webview) = app.get_webview("main") {
            let window = webview.window();
            ProfileRecovery::startup_step(
                "Failed to configure the macOS title bar",
                (|| {
                    window.set_decorations(true)?;
                    window.set_title_bar_style(TitleBarStyle::Overlay)?;
                    let background = Some(Color::from((9, 9, 11, 255)));
                    window.set_background_color(background)?;
                    webview.set_background_color(background)?;
                    macos_traffic_lights::install_fullscreen_recovery(&webview)?;
                    Ok::<(), Box<dyn std::error::Error>>(())
                })(),
            )?;
        }

        let app_handle = app.handle().clone();
        if let Err(error) = app_handle.run_on_main_thread(|| {
            if let Err(error) = macos_window_menu::rebind_visible_windows_menu() {
                tracing::warn!("Failed to rebind macOS Window menu: {}", error);
            }
        }) {
            tracing::warn!("Failed to schedule macOS Window menu rebinding: {}", error);
        }
    }

    let app_handle = app.handle().clone();
    let pool_state = app.state::<DbPool>().inner().clone();
    let app_data_dir = ProfileRecovery::startup_step(
        "Failed to resolve Macro profile directory",
        app_handle.path().app_data_dir(),
    )?;
    let app_config_dir = ProfileRecovery::startup_step(
        "Failed to resolve desktop configuration directory",
        app_handle.path().app_config_dir(),
    )?;
    let config_root = ProfileRecovery::startup_step(
        "Failed to resolve Macro configuration directory",
        config::resolve_config_root(&app_config_dir).map_err(|error| error.message),
    )?;
    let external_codex_auth =
        std::env::var_os("ARGENTIC_CODEX_AUTH_FILE").map(std::path::PathBuf::from);
    let local_data = app_handle.path().app_local_data_dir().ok();
    let cache = app_handle.path().app_cache_dir().ok();
    let logs = core::platform_log_dir();
    let legacy_settings = core::config::legacy_settings_paths();
    let mut private_locations = vec![app_config_dir.as_path(), config_root.as_path()];
    private_locations.extend(local_data.as_deref());
    private_locations.extend(cache.as_deref());
    private_locations.extend(logs.as_deref());
    private_locations.extend(external_codex_auth.as_deref());
    private_locations.extend(legacy_settings.iter().map(|path| path.as_path()));
    ProfileRecovery::startup_step(
        "Failed to protect the Macro profile from generic filesystem access",
        fs::private_profile::install(&app_data_dir, &private_locations),
    )?;
    tauri::async_runtime::block_on(local_backup::process_startup(&app_data_dir, &config_root))?;

    // Prepared recovery must run before parsing potentially damaged runtime.json.
    let mut config =
        ProfileRecovery::startup_step("Failed to load Macro configuration", load_config())?;
    tracing::info!("Configured workspace path: {:?}", config.workspace_path);
    let state_manager = ProfileRecovery::startup_step(
        "Failed to initialize Macro state storage",
        state_manager::StateManager::initialize(&app_data_dir),
    )?;
    let config_manager = ProfileRecovery::startup_step(
        "Failed to initialize Macro configuration",
        tauri::async_runtime::block_on(config::ConfigManager::initialize(config_root.clone()))
            .map_err(|error| error.message),
    )?;
    let config_snapshot = ProfileRecovery::startup_step(
        "Failed to read Macro runtime configuration",
        tauri::async_runtime::block_on(config_manager.get_snapshot(&[]))
            .map_err(|error| error.message),
    )?;
    if let Some(runtime) = config_snapshot.effective.get("runtime") {
        ProfileRecovery::startup_step(
            "Failed to apply Macro runtime configuration",
            apply_runtime_workspace(&mut config, runtime),
        )?;
    }
    ProfileRecovery::startup_step(
        "Failed to prepare desktop workspace",
        finalize_desktop_workspace_path(&mut config, &app_data_dir),
    )?;
    let config_watcher =
        start_desktop_config_watcher(config_root, config_manager.clone(), app_handle.clone())?;
    ProfileRecovery::startup_step(
        "Failed to install Macro configuration manager",
        config::install_runtime_config_manager(config_manager.clone())
            .map_err(|error| error.message),
    )?;

    // WorkspaceMetadataRoot is stable; WorkspaceRoot can be retargeted at runtime.
    let workspace_path = config.workspace_path;
    tracing::info!(
        "Resolved workspace path: {:?} ({:?})",
        workspace_path,
        config.workspace_path_source
    );
    let workspace_metadata_root =
        WorkspaceMetadataRoot(Arc::new(RwLock::new(workspace_path.clone())));
    let workspace_runtime_root: WorkspaceRoot = Arc::new(RwLock::new(workspace_path));
    let tool_host_config = ProfileRecovery::startup_step(
        "Failed to start Macro tool host",
        tool_host::start(
            workspace_metadata_root.clone(),
            app.state::<GitState>().inner().clone(),
        ),
    )?;
    app.manage(state_manager);
    app.manage(config_manager);
    app.manage(config_watcher);
    app.manage(workspace_metadata_root);
    app.manage(workspace_runtime_root);
    app.manage(tool_host_config);

    // No frontend consumer subscribes to fs:change. Keep the watcher
    // dormant until a consumer and workspace-root retargeting exist.

    architect_launch::schedule::start_worker(app_handle.clone());

    // Initialize database asynchronously
    tauri::async_runtime::spawn(async move {
        match db::init_db(&app_handle).await {
            Ok(pool) => match architect_launch::recovery::startup(
                app_handle.state::<agsdl_host::HostState>().inner(),
                &pool,
                app_handle.state::<config::ConfigManager>().inner(),
                &app_data_dir,
                &app_handle.state::<ai::AiState>().stream_tasks,
            )
            .await
            {
                Ok(()) => match ai::chatgpt::recover_auth_mutations(&pool).await {
                    Ok(()) => match pool_state.set_ready(pool.clone()).await {
                        Ok(()) => {
                            tracing::info!("Database initialized successfully");
                            db::schedule_architect_launch_cleanup(&app_handle, pool);
                        }
                        Err(error) => tracing::error!(
                            "Failed to validate database opening: {}",
                            error.message
                        ),
                    },
                    Err(error) => {
                        pool_state.set_failed(error.clone()).await;
                        tracing::error!(
                            "Failed to recover durable authentication mutations: {error}"
                        );
                    }
                },
                Err(error) => {
                    pool_state.set_failed(error.message.clone()).await;
                    tracing::error!("Failed to recover previous executions: {}", error.message);
                }
            },
            Err(e) => {
                pool_state.set_failed(e.to_string()).await;
                tracing::error!("Failed to initialize database: {}", e);
            }
        }
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_process_environment();

    // Initialize logging
    init_logging();

    tracing::info!("Starting Macro application");

    let pending_downgrade_activation = Arc::new(AtomicBool::new(false));
    let setup_pending_downgrade_activation = pending_downgrade_activation.clone();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build());

    #[cfg(all(debug_assertions, feature = "browser-runtime-debug"))]
    let builder = builder.plugin(tauri_remote_ui::init());

    let app = builder
        .on_page_load(|webview, payload| {
            commands::chat_admission::on_page_load(webview, payload.event());
            operate_browser::on_page_load(webview, payload.event());
        })
        .manage(AppQuitState::default())
        .manage(operate_browser::chrome::ChromeLink::default())
        .manage(operate_browser::preview::Previews::default())
        .manage(operate_browser::preview::recording::Review::default())
        .manage(operate_browser::profiles::Profiles::default())
        .manage(DbPool::default())
        .manage(db::connect_transfer::reader_runtime::ArchiveReaderRuntime::default())
        .manage(diagnostics::DiagnosticReportStore::default())
        .manage(AiState::default())
        .manage(agsdl_host::HostState::default())
        .manage(agsdl_intent_coordinator::IntentCoordinator::default())
        .manage(ai::admitted_http::AdmittedHttp::default())
        .manage(connect::TransferRuntime::default())
        .manage(db::chat_admission::runtime::ChatAdmissionRuntime::default())
        .manage(GitState::new())
        .manage(commands::mcp::McpRuntimeManager::production())
        .manage(commands::mcp::private_call::PrivateCalls::default())
        .manage(architect_launch::private_access::OperatePrivateAccess::default())
        .manage(commands::workspace::ProjectOperationStore::default())
        .manage(commands::terminal::TerminalSessionStore::default())
        .setup(move |app| {
            commands::pilot_secrets::setup(app.handle());
            match app_updates::staged_update_requires_native_confirmation(app.handle()) {
                Ok(true) => {
                    // Wait for RunEvent::Ready, after setup has finished its migrations.
                    setup_pending_downgrade_activation.store(true, Ordering::Release);
                }
                Ok(false) => {
                    if let Err(error) = app_updates::activate_staged_update(app.handle(), false) {
                        tracing::error!(%error, "Failed to activate staged application update");
                    }
                }
                Err(error) => {
                    tracing::error!(%error, "Failed to inspect staged application update");
                }
            }
            #[cfg(all(debug_assertions, feature = "browser-runtime-debug"))]
            if std::env::var("MACRO_TAURI_BROWSER_BRIDGE").as_deref() == Ok("1") {
                let bridge_port = browser_runtime_port::parse(
                    std::env::var("MACRO_TAURI_BROWSER_BRIDGE_PORT")
                        .ok()
                        .as_deref(),
                )
                .expect("Invalid QA browser bridge port");
                let bridge_token = std::env::var("MACRO_TAURI_BROWSER_BRIDGE_TOKEN").expect(
                    "MACRO_TAURI_BROWSER_BRIDGE_TOKEN doit être défini par le lanceur debug",
                );
                let browser_origin = std::env::var("MACRO_TAURI_BROWSER_ORIGIN")
                    .unwrap_or_else(|_| "http://127.0.0.1:1422".into());
                let origin = url::Url::parse(&browser_origin).expect("Invalid QA browser origin");
                assert!(
                    origin.scheme() == "http"
                        && origin.host_str() == Some("127.0.0.1")
                        && origin.username().is_empty()
                        && origin.password().is_none()
                        && origin.path() == "/"
                        && origin.query().is_none()
                        && origin.fragment().is_none(),
                    "QA browser origin must remain on loopback"
                );
                let bridge_port = std::env::var("MACRO_TAURI_BROWSER_BRIDGE_PORT")
                    .unwrap_or_else(|_| "1430".into())
                    .parse::<u16>()
                    .expect("Invalid QA bridge port");
                assert!(
                    bridge_port >= 1024,
                    "QA bridge requires an unprivileged port"
                );
                install_browser_runtime_event_relays(app.handle());
                let browser_bridge_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let bridge_config = RemoteUiConfig::default()
                        .set_port(Some(bridge_port))
                        .set_websocket_origin(&browser_origin)
                        .set_websocket_token(bridge_token);
                    match browser_bridge_handle.start_remote_ui(bridge_config).await {
                        Ok(()) => {
                            tracing::info!("Debug browser runtime bridge ready at {browser_origin}")
                        }
                        Err(error) => {
                            tracing::error!("Failed to start debug browser runtime bridge: {error}")
                        }
                    }
                });
            }

            let recovery = initialize_desktop_profile(app).err();
            if recovery.is_some() {
                setup_pending_downgrade_activation.store(false, Ordering::Release);
            }
            app.manage(local_backup::StartupRecovery(recovery));
            Ok(())
        })
        .invoke_handler(profile_handler![
            host_telemetry::host_telemetry_read,
            commands::mcp_account::mcp_account_listen,
            commands::mcp_account::mcp_account_answer,
            commands::pilot_device::pilot_device_name,
            commands::pilot_secrets::pilot_vault_activate,
            commands::pilot_secrets::pilot_vault_invalidate,
            commands::pilot_secrets::pilot_vault_resume,
            commands::pilot_secrets::pilot_secret_read,
            commands::pilot_secrets::pilot_secret_write,
            commands::pilot_secrets::pilot_secret_delete,
            commands::pilot_secrets::server::macro_server_device_key,
            commands::pilot_secrets::server::macro_server_seal,
            commands::pilot_secrets::server::macro_server_open,
            // Database commands
            commands::db_get_initialization_status,
            commands::db_retry_initialize,
            config::config_get_snapshot,
            config::config_get_document,
            config::config_get_schema,
            config::config_validate_document,
            config::config_apply_patch,
            config::config_reset_path,
            config::config_reload,
            config::config_open_directory,
            config::config_accept_pending_change,
            config::config_reject_pending_change,
            config::config_list_pending_changes,
            config::config_list_orphan_secrets,
            local_backup::profile_startup_recovery,
            local_backup::profile_recovery_retry,
            local_backup::profile_recovery_reveal,
            local_backup::local_backup_schedule,
            local_backup::local_backup_status,
            local_backup::local_backup_acknowledge,
            config::config_delete_orphan_secret,
            config::config_list,
            config::config_get,
            config::config_validate,
            config::config_patch,
            state_manager::state_get_snapshot,
            state_manager::state_set_value,
            state_manager::state_delete_value,
            state_manager::state_clear,
            app_updates::app_update_status,
            app_updates::app_update_check_and_stage,
            app_updates::app_update_exit_after_clean_shutdown,
            app_updates::app_exit_cleanly,
            app_shutdown::app_shutdown_active_runs,
            app_shutdown::app_shutdown_prepare,
            app_updates::app_update_discard,
            app_updates::app_update_install_now,
            app_updates::app_installer_close_request_pending,
            app_updates::app_installer_close_respond,
            diagnostics::app_diagnostic_generate,
            diagnostics::app_diagnostic_save,
            frontend_log,
            show_main_window,
            window_close,
            window_minimize,
            window_maximize,
            window_unmaximize,
            window_toggle_maximize,
            window_is_maximized,
            window_set_size,
            window_set_position,
            window_outer_size,
            window_outer_position,
            window_scale_factor,
            window_set_zoom,
            window_set_traffic_light_position,
            commands::db_list_conversations,
            commands::conversation_catalog::db_conversation_catalog_version,
            commands::conversation_catalog::db_conversation_catalog_page,
            commands::conversation_content::db_conversation_content_version,
            commands::conversation_content::db_conversation_content_metadata,
            commands::conversation_content::db_conversation_content_window,
            commands::conversation_management::db_conversation_metadata,
            commands::conversation_management::db_conversation_set_archives,
            commands::conversation_management::db_conversation_response_version,
            commands::conversation_management::db_conversation_acknowledge,
            commands::conversation_management::db_conversation_action,
            commands::conversation_management::db_conversation_import_archives,
            commands::conversation_management::db_get_message,
            commands::conversation_management::db_get_pilot_reflection_message,
            commands::conversation_management::db_list_messages_bounded,
            commands::db_get_chat_snapshot,
            commands::db_get_chat_bootstrap_snapshot,
            commands::db_get_conversation,
            commands::db_create_conversation,
            commands::db_rename_conversation,
            commands::db_update_conversation_details,
            commands::db_update_conversation_scope,
            commands::db_update_conversation_ai_selection,
            commands::db_delete_conversation_by_id,
            commands::db_delete_conversations_by_ids,
            agsdl_host_codex_adapter::execution_codex_status,
            agsdl_host_claude::execution_claude_status,
            agsdl_host_claude::execution_claude_set_api_key,
            commands::agsdl_execution::execution_model_choices,
            commands::agsdl_execution::execution_preflight,
            commands::agsdl_execution::execution_list_runs030,
            commands::agsdl_execution::execution_update_operate_inbox,
            commands::agsdl_execution::execution_read_humans030,
            commands::agsdl_execution::execution_submit_human030,
            commands::agsdl_execution::execution_start,
            commands::agsdl_execution::execution_read_runtime_projection030,
            commands::agsdl_execution::execution_submit_human030,
            commands::agsdl_execution::execution_stage_intent,
            commands::agsdl_execution::execution_read_intents,
            commands::agsdl_execution::execution_read_run_correlation030,
            commands::agsdl_execution::execution_read_intent,
            commands::agsdl_execution::execution_submit_intent,
            commands::agsdl_execution::execution_close_intent,
            commands::agsdl_execution::execution_deliver030,
            commands::agsdl_execution::execution_control030,
            commands::agsdl_execution::execution_delete030,
            commands::agsdl_execution::execution_stop,
            commands::agsdl_execution::execution_ensure_stop,
            commands::agsdl_execution::execution_read_snapshot,
            commands::tool_invocations::db_record_tool_invocation,
            commands::tool_invocations::db_complete_tool_invocation,
            commands::tool_invocations::db_mark_tool_invocation_unknown,
            commands::tool_invocations::db_list_unresolved_tool_invocations,
            commands::goal_audit::db_record_goal_audit_transition,
            commands::goal_audit::db_link_goal_audit_child_conversation,
            commands::goal_audit::db_reserve_goal_audit_child_conversation,
            commands::goal_auditor_read::tool_execute_goal_auditor_read,
            commands::goal_audit::db_get_current_conversation_goal,
            commands::goal_audit::db_activate_conversation_goal,
            commands::goal_audit::db_update_conversation_goal,
            commands::goal_audit::db_deactivate_conversation_goal,
            commands::goal_audit::db_get_conversation_goal_audit,
            commands::goal_audit::db_list_conversation_goal_audits,
            commands::goal_audit::db_list_recoverable_conversation_goal_audits,
            commands::goal_audit::db_apply_conversation_goal_verdict,
            commands::db_toggle_pin_conversation,
            commands::db_list_messages,
            operate_browser::operate_browser_sync,
            operate_browser::operate_browser_close,
            operate_browser::detached::operate_browser_focus,
            operate_browser::navigation::operate_browser_navigate,
            operate_browser::navigation::operate_browser_find,
            operate_browser::navigation::operate_browser_open_chrome,
            operate_browser::chrome::install::operate_chrome_setup,
            operate_browser::chrome::operate_chrome_pair,
            operate_browser::chrome::operate_chrome_control,
            operate_browser::preview::operate_browser_capture,
            operate_browser::preview::diagnostics::operate_browser_diagnostics,
            operate_browser::preview::recording::operate_browser_record,
            operate_browser::preview::recording::operate_browser_finish_recording,
            operate_browser::preview::recording::operate_browser_save_recording,
            operate_browser::profiles::operate_browser_profiles,
            operate_browser::preview::access::operate_browser_grant,
            operate_browser::preview::access::operate_browser_revoke,
            operate_browser::preview::access::operate_browser_agent_check,
            operate_browser::preview::access::operate_browser_observe,
            operate_browser::preview::access::operate_browser_act,
            commands::agsdl_execution::architect_launch_prepare,
            commands::agsdl_execution::architect_launch_install_argentic_config,
            commands::agsdl_execution::architect_launch_get_automatic_folder,
            commands::agsdl_execution::architect_launch_set_automatic_folder,
            commands::agsdl_execution::architect_launch_start,
            commands::agsdl_execution::architect_schedule_list,
            commands::agsdl_execution::architect_schedule_save,
            commands::agsdl_execution::architect_schedule_action,
            commands::agsdl_execution::architect_launch_set_secret,
            commands::agsdl_execution::architect_launch_run_systems,
            commands::agsdl_execution::architect_launch_open_folder,
            commands::architect_library::architect_migrate_legacy,
            commands::architect_library::architect_export_original_envelope,
            commands::architect_library::architect_list_projects,
            commands::architect_library::architect_create_project,
            commands::architect_library::architect_list_blueprints,
            commands::architect_library::architect_rename_blueprint,
            commands::architect_library::architect_create_blueprint,
            commands::architect_library::architect_get_draft,
            commands::architect_library::architect_save_draft,
            commands::architect_library::architect_validate_draft,
            commands::architect_library::architect_read_project_file,
            commands::architect_library::architect_inspect_import,
            commands::architect_library::architect_commit_import,
            commands::architect_library::architect_discard_import,
            commands::architect_library::architect_execution_hidden_agents,
            commands::architect_library::architect_export_archive,
            commands::architect_library::architect_export_project,
            commands::architect_library::architect_attach_conversation,
            commands::architect_library::architect_ensure_conversation,
            commands::architect_library::architect_save_version,
            commands::architect_library::architect_list_versions,
            commands::architect_library::architect_get_version,
            commands::architect_library::architect_publication_source,
            commands::architect_library::architect_publication_archive,
            commands::architect_library::architect_delete_version,
            commands::architect_library::architect_adapt_version,
            commands::architect_library::architect_adapt_recovery_draft,
            commands::architect_library::architect_record_use,
            commands::architect_library::architect_release_use,
            commands::architect_library::architect_list_uses,
            commands::architect_library::architect_import_blueprint,
            commands::pilot_files::pilot_files_inspect_attachments,
            commands::pilot_files::db_pilot_message_images,
            commands::pilot_secrets::connect_transfer_send,
            commands::pilot_secrets::connect_transfer_receive,
            commands::pilot_secrets::connect_transfer_interrupt_idle,
            commands::pilot_secrets::connect_transfer_reconcile,
            commands::connect_archive::connect_archive_open,
            commands::connect_archive::connect_archive_page,
            commands::connect_archive::connect_archive_materialize,
            commands::connect_archive::connect_archive_release,
            commands::pilot_files::pilot_files_authorize,
            commands::pilot_files::pilot_files_begin,
            commands::pilot_files::pilot_files_chunk,
            commands::pilot_files::pilot_files_status,
            commands::pilot_files::pilot_files_finalize,
            commands::pilot_files::pilot_files_abort,
            commands::pilot_files::pilot_files_prepare_send,
            commands::pilot_files::pilot_files_send_read,
            commands::pilot_files::pilot_files_send_mark,
            commands::pilot_files::pilot_files_list,
            commands::pilot_files::pilot_files_read,
            commands::pilot_tools::pilot_tool_traces_list,
            commands::pilot_tools::pilot_tool_trace_read,
            commands::db_get_conversation_source_snapshot,
            commands::db_search_messages,
            commands::db_create_message,
            commands::db_import_messages,
            commands::db_update_message,
            commands::db_delete_messages_after,
            commands::db_delete_conversation_turn,
            commands::db_trim_conversation_replay,
            commands::db_prepare_conversation_replay,
            commands::db_restore_conversation_replay,
            commands::db_complete_conversation_replay,
            commands::db_mark_conversation_replay_launched,
            commands::db_finalize_conversation_replay,
            commands::db_list_conversation_citations,
            commands::db_get_conversation_citation_content,
            commands::db_upsert_conversation_citation,
            commands::db_delete_conversation_citation,
            commands::db_delete_conversation_citations,
            commands::db_get_conversation_toolbox_state,
            commands::db_upsert_conversation_toolbox_state,
            commands::db_delete_conversation_toolbox_state,
            commands::db_get_architect_plan_conversation_sync,
            commands::db_get_architect_plan_conversation_sync_for_plan,
            commands::db_upsert_architect_plan_conversation_sync,
            commands::db_delete_architect_plan_conversation_sync,
            commands::db_list_provider_configs,
            commands::db_get_provider_config,
            commands::db_reveal_provider_api_key,
            commands::db_update_provider_config,
            commands::db_create_provider_config,
            commands::db_delete_provider_config,
            commands::speech::speech_list_provider_configs,
            commands::speech::speech_create_provider_config,
            commands::speech::speech_update_provider_config,
            commands::speech::speech_delete_provider_config,
            commands::speech::speech_transcribe,
            commands::ai_get_dev_provider_overrides,
            commands::ai::ai_start_chatgpt_auth,
            commands::ai::ai_provision_macro_ai,
            commands::ai::ai_get_copilot_status,
            commands::ai::ai_download_copilot_runtime,
            commands::ai::ai_cancel_copilot_runtime_download,
            commands::ai::ai_start_copilot_auth,
            commands::ai::ai_cancel_copilot_auth,
            commands::ai::ai_cancel_chatgpt_auth,
            commands::ai::ai_disconnect_provider_auth,
            commands::ai::ai_sync_provider_models,
            commands::chat_admission::chat_admission_open_browser,
            commands::chat_admission::chat_admission_mode,
            commands::chat_admission::chat_admission_copy_restored,
            commands::chat_admission::chat_admission_restored_message_images,
            commands::chat_admission::chat_admission_begin_reconciliation,
            commands::chat_admission::chat_admission_complete_reconciliation,
            commands::chat_admission::chat_admission_begin_intent,
            commands::chat_admission::chat_admission_finish_intent,
            commands::chat_admission::chat_admission_write_approval_registry,
            commands::chat_admission::chat_admission_complete_steer_handoff,
            commands::chat_admission::chat_admission_complete_question_handoff,
            commands::chat_admission::chat_admission_reserve_response,
            commands::chat_admission::chat_admission_prepare_response_recovery,
            commands::chat_admission::chat_admission_recover_response,
            commands::chat_admission::chat_admission_close_browser,
            commands::chat_admission::chat_admission_begin,
            commands::chat_admission::chat_admission_close_preparation,
            commands::chat_admission::chat_admission_join_provider,
            commands::chat_admission::chat_admission_finish_response,
            commands::chat_admission::chat_admission_acknowledge_completion,
            commands::chat_admission::chat_admission_finish_compaction,
            commands::chat_admission::chat_admission_http_start,
            commands::chat_admission::chat_admission_http_read,
            commands::chat_admission::chat_admission_http_finish,
            ai::argentic_chat::ai_run_argentic_chat,
            #[cfg(all(debug_assertions, feature = "browser-runtime-debug"))]
            ai::argentic_chat::ai_run_argentic_chat_browser,
            ai::argentic_chat::ai_reply_argentic_chat,
            ai::argentic_chat::ai_cancel_argentic_chat,
            commands::ai::ai_stream_chat,
            commands::ai::ai_cancel_stream,
            commands::http_resources::http_release_webview_resource,
            commands::ai::ai_submit_tool_result,
            // Git metadata commands
            commands::db_upsert_git_repository,
            commands::db_upsert_git_worktree,
            commands::db_list_git_worktrees,
            // Workspace commands
            commands::workspace::workspace_get_bootstrap,
            commands::workspace::workspace_resolve_project_icons,
            commands::workspace::workspace_list_projects,
            commands::workspace::workspace_list_tasks,
            commands::workspace::workspace_get_metadata,
            commands::workspace::workspace_get_project_registry_diagnostics,
            commands::workspace::workspace_recover_missing_metadata,
            commands::workspace::workspace_discover_recoverable_projects,
            commands::workspace::workspace_reconcile_project_registry_from_hints,
            commands::workspace::workspace_get_active_root,
            commands::workspace::workspace_architect_list_plans,
            commands::workspace::workspace_architect_activate_plan_head,
            commands::workspace::workspace_architect_activate_plan_chat,
            commands::workspace::workspace_architect_invalidate,
            commands::workspace::workspace_preview_project_git_setup,
            commands::workspace::workspace_cancel_project_operation,
            commands::workspace::workspace_set_active_root,
            commands::workspace::workspace_create_project,
            commands::workspace::workspace_create_project_with_git_setup,
            commands::workspace::workspace_create_new_project_repo,
            commands::workspace::workspace_import_git_repo,
            commands::workspace::workspace_rename_project_group,
            commands::workspace::workspace_create_project_group,
            commands::workspace::workspace_move_project_to_group,
            commands::workspace::workspace_rename_project,
            commands::workspace::workspace_update_project_git_flow,
            commands::workspace::workspace_update_project_git_flow_with_setup,
            commands::workspace::workspace_preview_project_access_change,
            commands::workspace::workspace_update_project_access,
            commands::workspace::workspace_archive_project_group,
            commands::workspace::workspace_archive_project,
            commands::workspace::workspace_restore_project_group,
            commands::workspace::workspace_restore_project,
            commands::workspace::workspace_remove_project_group,
            commands::workspace::workspace_remove_project,
            commands::workspace::workspace_close_project,
            commands::workspace::workspace_debug_reset_project,
            commands::workspace::workspace_acquire_plan_lifecycle_lock,
            commands::workspace::workspace_renew_plan_lifecycle_lock,
            commands::workspace::workspace_release_plan_lifecycle_lock,
            commands::workspace::workspace_acquire_task_lifecycle_lock,
            commands::workspace::workspace_renew_task_lifecycle_lock,
            commands::workspace::workspace_release_task_lifecycle_lock,
            commands::workspace::workspace_quarantine_legacy_state_lock,
            commands::workspace::workspace_create_manual_feature_draft,
            commands::workspace::workspace_finalize_manual_feature,
            commands::workspace::workspace_pilot_mutate_manual_task,
            commands::workspace::workspace_bind_manual_feature_direct_checkpoint,
            commands::workspace::workspace_revert_manual_feature_to_draft,
            commands::workspace::workspace_delete_manual_feature_draft,
            commands::workspace::workspace_rename_manual_feature,
            commands::workspace::workspace_archive_manual_feature,
            commands::workspace::workspace_restore_manual_feature,
            commands::workspace::workspace_delete_manual_feature,
            commands::workspace::workspace_update_standalone_task_status,
            commands::workspace::workspace_update_manual_feature_merge_workflow,
            // Tool policy validation command
            commands::tool_get_mode_policy,
            commands::tool_validate_execution,
            commands::tool_execute_workspace,
            commands::tool_cancel_workspace,
            commands::mcp::mcp_store_env_secret,
            commands::mcp::mcp_delete_env_secret,
            commands::mcp::mcp_store_oauth_client_secret,
            commands::mcp::mcp_delete_oauth_client_secret,
            commands::mcp::mcp_oauth_authorize,
            commands::mcp::mcp_oauth_logout,
            commands::mcp::mcp_runtime_get_snapshot,
            commands::mcp::mcp_runtime_connect,
            commands::mcp::mcp_runtime_disconnect,
            commands::mcp::mcp_runtime_refresh_catalog,
            commands::mcp::mcp_runtime_call_tool,
            commands::mcp::private_call::mcp_private_call,
            commands::mcp::private_call::mcp_private_reply,
            commands::mcp::private_store::secret_request_store,
            commands::mcp::private_store::secret_request_storable_refs,
            architect_launch::private_access::operate_private_access_list,
            architect_launch::private_access::operate_private_access_reply,
            commands::mcp::mcp_runtime_cancel_operation,
            commands::mcp::mcp_runtime_open_interaction_port,
            commands::mcp::mcp_runtime_close_interaction_port,
            commands::mcp::mcp_runtime_list_pending_interactions,
            commands::mcp::mcp_runtime_respond_to_interaction,
            commands::web_fetch::web_fetch_execute,
            commands::web_fetch::web_fetch_cancel_execution,
            commands::skills::skills_list,
            commands::skills::skills_get,
            commands::skills::skills_install_from_local_path,
            commands::skills::skills_create_template,
            commands::skills::skills_open_location,
            commands::skills::skills_read_resource,
            commands::skills::skills_run_script,
            commands::repository_instructions::repository_instructions_load,
            commands::list_external_apps,
            commands::open_external_target,
            commands::terminal::terminal_list_tabs,
            commands::terminal::terminal_create_tab,
            commands::terminal::terminal_start_command_tab,
            commands::terminal::terminal_reconnect_tab,
            commands::terminal::terminal_read_tab,
            commands::terminal::terminal_update_tab_metadata,
            commands::terminal::terminal_write_input,
            commands::terminal::terminal_resize,
            commands::terminal::terminal_execute_command,
            commands::terminal::terminal_interrupt,
            commands::terminal::terminal_clear_tab,
            commands::terminal::terminal_close_tab,
            commands::terminal::terminal_create_session,
            commands::terminal::terminal_run,
            commands::terminal::terminal_read,
            commands::terminal::terminal_kill,
            // File System commands
            commands::fs::fs_read_file,
            commands::fs::fs_write_file,
            commands::fs::fs_list_dir,
            commands::fs::fs_search_files,
            commands::fs::fs_stat,
            commands::fs::fs_exists,
            commands::fs::fs_delete,
            // Git commands
            commands::git::git_status,
            commands::git::git_fetch,
            commands::git::git_log,
            commands::git::git_log_page,
            commands::git::git_branch_list,
            commands::git::git_branch_create,
            commands::git::git_branch_delete,
            commands::git::git_branch_delete_remote,
            commands::git::git_checkout,
            commands::git::git_merge_check,
            commands::git::git_merge,
            commands::git::git_guarded_merge_state,
            commands::git::git_start_merge_resolution,
            commands::git::git_fast_forward,
            commands::git::git_rebase_check,
            commands::git::git_rebase_branch,
            commands::git::git_commit,
            commands::git::git_add,
            commands::git::git_restore_paths,
            commands::git::git_reset,
            commands::git::git_abort_merge,
            commands::git::git_stash,
            commands::git::git_diff,
            commands::git::git_read_file_pair,
            commands::git::git_review_snapshot,
            commands::git::pilot_review_commit,
            commands::git::pilot_content_policy,
            commands::git::pilot_review_capture,
            commands::git::pilot_review_files,
            commands::git::pilot_review_read,
            commands::git::pilot_review_fresh,
            commands::git::pilot_review_release,
            commands::git::git_review_file,
            commands::git::git_cancel_review,
            commands::git::direct_checkpoint_ensure,
            commands::git::direct_checkpoint_resolve_id,
            commands::git::direct_checkpoint_remove,
            commands::git::direct_review_snapshot,
            commands::git::direct_review_file,
            commands::git::direct_stage_paths,
            commands::git::direct_unstage_paths,
            commands::git::direct_restore_worktree_paths,
            commands::git::direct_accept_changes,
            commands::git::git_read_conflict_file,
            commands::git::git_write_conflict_resolution,
            commands::git::git_accept_conflict_side,
            commands::git::git_complete_merge,
            commands::git::workflow::git_workflow,
            commands::git::workflow::cleanup::git_workflow_cleanup,
            commands::git::git_get_tree,
            commands::git::git_branch_worktree_inspect,
            commands::git::git_branch_worktree_create,
            commands::git::git_branch_worktree_remove,
            commands::git::git_worktree_inspect,
            commands::git::git_task_start_points,
            commands::git::git_worktree_create,
            commands::git::git_worktree_remove,
            commands::git::git_push,
            commands::git::git_remote_add_origin,
            commands::git::git_prepare_guarded_branch_sync,
            commands::git::git_guarded_branch_sync,
            commands::git::git_pull,
            commands::git::macro_branch_ensure,
            commands::git::macro_branch_status,
            commands::git::macro_branch_commit_if_dirty,
            commands::git::macro_branch_push,
            commands::git::macro_branch_pull,
            commands::db_list_provider_models,
            commands::db_upsert_provider_models,
            commands::db_get_conversation_compaction_state,
            commands::db_upsert_conversation_compaction_state,
            commands::db_insert_conversation_compaction_event,
            commands::db_delete_conversation_compaction_state,
            commands::db_set_provider_model_enabled,
            commands::db_set_all_provider_models_enabled,
            commands::db_register_manual_model,
            commands::db_update_manual_model,
            commands::db_delete_manual_model,
            commands::db_get_provider_settings,
            commands::db_update_provider_settings,
            commands::db_get_setting,
            commands::db_set_setting,
            commands::db_get_app_setting,
            commands::db_set_app_setting,
            commands::db_delete_app_setting,
            commands::db_compare_and_swap_app_setting,
            commands::db_get_project_context_state,
            commands::db_upsert_project_context_state,
            commands::db_delete_project_context_state,
            commands::db_get_session_context_state,
            commands::db_upsert_session_context_state,
            commands::db_reconcile_project_registry,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(move |app_handle, event| match event {
        tauri::RunEvent::Ready => {
            if pending_downgrade_activation.swap(false, Ordering::AcqRel) {
                // The native dialog's blocking API must run off Tauri's main thread.
                let update_app = app_handle.clone();
                std::thread::spawn(move || {
                    if let Err(error) = app_updates::activate_staged_update(&update_app, false) {
                        tracing::error!(%error, "Failed to activate staged application update");
                    }
                });
            }
        }
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::Destroyed,
            label,
            ..
        } if !operate_browser::detached::is_detached(&label) => {
            if label == "main" {
                operate_browser::detached::close_all(app_handle);
            }
            tracing::info!(
                event = "app_shutdown_window_destroyed",
                main = label == "main"
            );
            commands::chat_admission::retire_browser_from_native(app_handle, &label);
            commands::pilot_secrets::suspend("window_destroyed");
            app_handle.state::<connect::TransferRuntime>().revoke();
        }
        tauri::RunEvent::ExitRequested { api, code, .. }
            if code.is_none()
                && app_handle
                    .state::<local_backup::StartupRecovery>()
                    .0
                    .is_none() =>
        {
            tracing::info!(event = "app_shutdown_exit_request", explicit = false);
            api.prevent_exit();
            if let Some(window) = app_handle.get_window("main") {
                if let Err(error) = window.close() {
                    tracing::error!(%error, "Failed to request guarded application close");
                }
            }
        }
        tauri::RunEvent::ExitRequested { .. } => {
            let phase = app_shutdown::Phase::begin("exit_requested");
            commands::pilot_secrets::suspend("exit_requested");
            let app_quit_state = app_handle.state::<AppQuitState>();
            app_quit_state.mark_quitting("exit-requested");
            app_shutdown::run_phase("git_reviews", commands::git::cancel_all_git_reviews);
            app_shutdown::run_phase("mcp_runtime", || shutdown_mcp_runtime(app_handle));
            if !app_shutdown::run_phase("connect_runtime", || {
                tauri::async_runtime::block_on(
                    app_handle.state::<connect::TransferRuntime>().shutdown(),
                )
            }) {
                tracing::warn!("Connect transport cleanup remains unreconciled");
            }
            if app_shutdown::run_phase("owned_secret_operations", || {
                tauri::async_runtime::block_on(secrets::blocking::shutdown())
            })
            .is_err()
            {
                tracing::warn!("Secret operation owner did not finish cleanly");
            }
            app_shutdown::run_phase("filesystem_watcher", || {
                fs::watcher::shutdown_watcher(app_handle)
            });
            phase.finish(true);
        }
        tauri::RunEvent::Exit => {
            let phase = app_shutdown::Phase::begin("exit");
            commands::pilot_secrets::suspend("process_exit");
            let app_quit_state = app_handle.state::<AppQuitState>();
            app_quit_state.mark_quitting("exit");
            app_shutdown::run_phase("git_reviews", commands::git::cancel_all_git_reviews);
            app_shutdown::run_phase("mcp_runtime", || shutdown_mcp_runtime(app_handle));
            if !app_shutdown::run_phase("connect_runtime", || {
                tauri::async_runtime::block_on(
                    app_handle.state::<connect::TransferRuntime>().shutdown(),
                )
            }) {
                tracing::warn!("Connect transport cleanup remains unreconciled");
            }
            if app_shutdown::run_phase("owned_secret_operations", || {
                tauri::async_runtime::block_on(secrets::blocking::shutdown())
            })
            .is_err()
            {
                tracing::warn!("Secret operation owner did not finish cleanly");
            }
            app_shutdown::run_phase("filesystem_watcher", || {
                fs::watcher::shutdown_watcher(app_handle)
            });
            phase.finish(true);
        }
        _ => {}
    });
}

#[cfg(test)]
mod frontend_log_tests {
    use super::{
        normalize_frontend_log_level, normalize_frontend_log_scope, sanitize_frontend_log_message,
        truncate_for_frontend_log, FRONTEND_LOG_MESSAGE_LIMIT,
    };

    #[test]
    fn frontend_log_normalizes_known_and_unknown_levels() {
        assert_eq!(normalize_frontend_log_level("debug"), "debug");
        assert_eq!(normalize_frontend_log_level("INFO"), "info");
        assert_eq!(normalize_frontend_log_level("warning"), "warn");
        assert_eq!(normalize_frontend_log_level("error"), "error");
        assert_eq!(normalize_frontend_log_level("verbose"), "warn");
    }

    #[test]
    fn frontend_log_truncates_long_messages() {
        let message = "x".repeat(FRONTEND_LOG_MESSAGE_LIMIT + 10);
        let truncated = truncate_for_frontend_log(&message, FRONTEND_LOG_MESSAGE_LIMIT);

        assert_eq!(truncated.chars().count(), FRONTEND_LOG_MESSAGE_LIMIT + 3);
        assert!(truncated.ends_with("..."));
    }

    #[test]
    fn frontend_log_redacts_raw_browser_diagnostics() {
        let sanitized = sanitize_frontend_log_message(
            "frontend",
            "[Frontend:unhandledrejection] reason=secret user content",
        );

        assert_eq!(
            sanitized,
            "[Frontend:unhandledrejection] details_redacted=true"
        );
        assert!(!sanitized.contains("secret"));
    }

    #[test]
    fn frontend_log_keeps_allowlisted_streaming_diagnostics() {
        let message = r#"{"event":"provider_request_failed","status":400,"message":"secret"}"#;
        let sanitized = sanitize_frontend_log_message("streaming_chat", message);
        assert_eq!(sanitized, "event=provider_request_failed status=400");
        assert!(!sanitized.contains("secret"));
    }

    #[test]
    fn frontend_log_rejects_unknown_scopes_and_invalid_streaming_payloads() {
        assert_eq!(normalize_frontend_log_scope("secret"), "unknown");
        assert_eq!(
            sanitize_frontend_log_message("streaming_chat", "raw secret"),
            "event=invalid_diagnostic",
        );
    }

    #[test]
    fn project_registry_sibling_reconcile_command_is_not_registered() {
        let source = include_str!("lib.rs");
        let removed_command = concat!(
            "workspace_",
            "reconcile_project_registry_from_",
            "known_parent_dirs"
        );

        assert!(!source.contains(removed_command));
    }
}

#[cfg(all(test, target_os = "linux"))]
mod process_recovery_transport;

// Reuse the canonical generator in the existing test target when disk space
// cannot accommodate the additional static library and desktop bundle link.
#[cfg(test)]
extern crate self as macro_lib;
#[cfg(test)]
mod ipc_artifact_generation {
    mod artifacts {
        include!("../examples/generate_config/artifacts.rs");
    }
    mod registry {
        include!("../examples/generate_config/registry.rs");
    }
    mod register_ipc {
        include!("../examples/generate_config/register_ipc.rs");
    }

    fn run(check: bool) {
        let mut registry = registry::Registry::new(true);
        register_ipc::register(&mut registry).expect("IPC roots");
        let files = registry.artifacts(true).expect("IPC artifacts");
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("Repository root")
            .join("src/types/generated/ipc");
        artifacts::validate(&root, &files, check).expect("IPC artifact validation");
        if !check {
            artifacts::write(&root, &files).expect("IPC artifact generation");
        }
    }

    #[test]
    #[ignore = "Explicit generation writes the canonical IPC artifacts"]
    fn generate_ipc_artifacts() {
        run(false);
    }

    #[test]
    fn check_ipc_artifacts() {
        run(true);
    }
}

#[cfg(test)]
mod agsdl_host_command_boundary_tests;
