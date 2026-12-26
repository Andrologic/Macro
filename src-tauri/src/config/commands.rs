use super::manager::ReloadOutcome;
use super::{
    ConfigApiError, ConfigChangeSource, ConfigDocument, ConfigDocumentKind, ConfigManager,
    ConfigPatchRequest, ConfigPatchResult, ConfigScope, ConfigSnapshot, ConfigValidationResult,
    PendingSensitiveConfigChange,
};
use crate::core::mcp_ids::{build_mcp_oauth_client_secret_id, parse_mcp_oauth_client_secret_ref};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeSet;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

const EVENT_CHANGED: &str = "config://changed";
const EVENT_INVALID: &str = "config://invalid";
const EVENT_PENDING: &str = "config://pending-sensitive-change";
const EVENT_RESTART: &str = "config://restart-required";

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(ts_rs::TS)]
pub struct OrphanSecretDto {
    pub id: String,
    pub namespace: String,
    pub secret_type: String,
    pub secret_ref: String,
}

fn collect_secret_references(value: &Value, target: &mut BTreeSet<String>) {
    match value {
        Value::String(value) if value.starts_with("macro-secret://") => {
            target.insert(value.clone());
        }
        Value::Array(values) => {
            for value in values {
                collect_secret_references(value, target);
            }
        }
        Value::Object(values) => {
            for value in values.values() {
                collect_secret_references(value, target);
            }
        }
        _ => {}
    }
}

fn referenced_secret_ids(documents: &[Value]) -> (BTreeSet<String>, BTreeSet<String>) {
    let mut api_keys = BTreeSet::new();
    let mut sessions = BTreeSet::new();
    let mut references = BTreeSet::new();
    for document in documents {
        collect_secret_references(document, &mut references);
    }
    for reference in references {
        if let Some(id) = reference.strip_prefix("macro-secret://mcp-env/") {
            api_keys.insert(format!("mcp-env:{}", id.replacen('/', ":", 1)));
        } else if let Some(server_id) = parse_mcp_oauth_client_secret_ref(&reference) {
            api_keys.insert(build_mcp_oauth_client_secret_id(server_id));
        } else if let Some(id) = reference.strip_prefix("macro-secret://speech/") {
            api_keys.insert(format!("speech-provider:{id}"));
            api_keys.insert(format!("speech:{id}"));
        } else if let Some(id) = reference.strip_prefix("macro-secret://providers/") {
            api_keys.insert(id.to_string());
        } else if let Some(id) = reference.strip_prefix("macro-secret://chatgpt/") {
            sessions.insert(id.to_string());
        }
    }
    for document in documents {
        if let Some(providers) = document.get("providers").and_then(Value::as_object) {
            for provider_id in providers.keys() {
                api_keys.insert(provider_id.clone());
                sessions.insert(provider_id.clone());
            }
        }
        if let Some(speech_providers) = document.get("speechProviders").and_then(Value::as_object) {
            for provider_id in speech_providers.keys() {
                api_keys.insert(format!("speech-provider:{provider_id}"));
                api_keys.insert(format!("speech:{provider_id}"));
            }
        }
    }
    // The registered controlled Claude engine consumes this reserved secret
    // without creating an HTTP provider document.
    api_keys.insert("claude-native".into());
    (api_keys, sessions)
}

pub async fn list_orphan_secrets(
    manager: &ConfigManager,
) -> Result<Vec<OrphanSecretDto>, ConfigApiError> {
    let documents = manager.secret_reference_documents().await;
    let (api_keys, sessions) = referenced_secret_ids(&documents);
    let entries = crate::secrets::list_secret_metadata_async()
        .await
        .map_err(|error| ConfigApiError {
            code: "config.secrets.read_failed".to_string(),
            message: format!("Failed to read secret metadata: {error}"),
            document: None,
            diagnostics: Vec::new(),
        })?;
    Ok(entries
        .into_iter()
        .filter(|entry| {
            if entry.namespace == "system" {
                return false;
            }
            match entry.secret_type.as_str() {
                "chatgptSession" => !sessions.contains(&entry.id),
                _ => !api_keys.contains(&entry.id),
            }
        })
        .map(|entry| OrphanSecretDto {
            id: entry.id,
            namespace: entry.namespace,
            secret_type: entry.secret_type,
            secret_ref: entry.secret_ref,
        })
        .collect())
}

#[tauri::command]
pub async fn config_list_orphan_secrets(
    manager: State<'_, ConfigManager>,
) -> Result<Vec<OrphanSecretDto>, ConfigApiError> {
    list_orphan_secrets(manager.inner()).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(ts_rs::TS)]
pub struct DeleteOrphanSecretRequest {
    id: String,
    secret_type: String,
}

#[cfg(test)]
static ORPHAN_DELETE_PAUSE: std::sync::Mutex<
    Option<(
        tokio::sync::oneshot::Sender<()>,
        tokio::sync::oneshot::Receiver<()>,
    )>,
> = std::sync::Mutex::new(None);

#[cfg(test)]
async fn pause_before_orphan_delete() {
    let pause = ORPHAN_DELETE_PAUSE.lock().unwrap().take();
    if let Some((reached, release)) = pause {
        let _ = reached.send(());
        let _ = release.await;
    }
}

pub async fn delete_orphan_secret(
    manager: &ConfigManager,
    request: DeleteOrphanSecretRequest,
) -> Result<(), ConfigApiError> {
    if !matches!(request.secret_type.as_str(), "apiKey" | "chatgptSession") {
        return Err(ConfigApiError {
            code: "config.secrets.invalid_type".to_string(),
            message: "Invalid secret type for deletion.".to_string(),
            document: None,
            diagnostics: Vec::new(),
        });
    }
    let _reference_guard = manager.lock_secret_references().await;
    crate::secrets::blocking::with_guard(_reference_guard, async {
        let is_orphan = list_orphan_secrets(manager)
            .await?
            .into_iter()
            .any(|entry| entry.id == request.id && entry.secret_type == request.secret_type);
        if !is_orphan {
            return Err(ConfigApiError {
                code: "config.secrets.not_orphan".to_string(),
                message: "This secret is still in use or no longer exists.".to_string(),
                document: None,
                diagnostics: Vec::new(),
            });
        }
        #[cfg(test)]
        pause_before_orphan_delete().await;
        crate::secrets::delete_secret_metadata_async(&request.id, &request.secret_type)
            .await
            .map_err(|error| ConfigApiError {
                code: "config.secrets.delete_failed".to_string(),
                message: format!("Failed to delete orphan secret: {error}"),
                document: None,
                diagnostics: Vec::new(),
            })
    })
    .await
}

#[tauri::command]
pub async fn config_delete_orphan_secret(
    manager: State<'_, ConfigManager>,
    request: DeleteOrphanSecretRequest,
) -> Result<(), ConfigApiError> {
    delete_orphan_secret(manager.inner(), request).await
}

/// Private tools use the admitted conversation identity. A caller never
/// supplies a permission level as part of a tool invocation.
pub(crate) async fn conversation_snapshot(
    manager: &ConfigManager,
    pool: &crate::commands::DbPool,
    project_ids: &[String],
    conversation_id: Option<&str>,
) -> Result<ConfigSnapshot, ConfigApiError> {
    let Some(id) = conversation_id else {
        return manager.get_snapshot(project_ids).await;
    };
    let unavailable = || ConfigApiError {
        code: "config.conversation.permission".into(),
        message: "Impossible de vérifier les permissions de la conversation.".into(),
        document: None,
        diagnostics: vec![],
    };
    let db = pool.wait_until_ready().await.map_err(|_| unavailable())?;
    let key = crate::db::repository::conversation_permission_key(id);
    let permission = crate::db::repository::get_app_setting(&db, &key)
        .await
        .map_err(|_| unavailable())?
        .map(|row| serde_json::from_str(&row.value_json))
        .transpose()
        .map_err(|_| unavailable())?;
    manager
        .snapshot_with_permission(project_ids, permission)
        .await
}

#[tauri::command]
pub async fn config_get_snapshot(
    manager: State<'_, ConfigManager>,
    pool: State<'_, crate::commands::DbPool>,
    conversation_id: Option<String>,
    project_ids: Option<Vec<String>>,
    observe_only: Option<bool>,
) -> Result<ConfigSnapshot, ConfigApiError> {
    let project_ids = project_ids.unwrap_or_default();
    if observe_only.unwrap_or(false) {
        manager.get_loaded_snapshot(&project_ids).await
    } else {
        conversation_snapshot(&manager, &pool, &project_ids, conversation_id.as_deref()).await
    }
}

#[tauri::command]
pub async fn config_get_document(
    manager: State<'_, ConfigManager>,
    kind: ConfigDocumentKind,
    scope: Option<ConfigScope>,
) -> Result<ConfigDocument, ConfigApiError> {
    manager.get_document(kind, scope.unwrap_or_default()).await
}

#[tauri::command]
pub fn config_get_schema(
    manager: State<'_, ConfigManager>,
    kind: ConfigDocumentKind,
) -> Result<Value, ConfigApiError> {
    manager.get_schema(kind)
}

#[tauri::command]
pub fn config_validate_document(
    manager: State<'_, ConfigManager>,
    kind: ConfigDocumentKind,
    scope: Option<ConfigScope>,
    document: Value,
) -> ConfigValidationResult {
    manager.validate(kind, scope.unwrap_or_default(), &document)
}

#[tauri::command]
pub async fn config_apply_patch(
    app: AppHandle,
    manager: State<'_, ConfigManager>,
    mut request: ConfigPatchRequest,
) -> Result<ConfigPatchResult, ConfigApiError> {
    request.source = ConfigChangeSource::UserInterface;
    let result = manager.apply_patch(request).await?;
    emit_patch_events(&app, &result);
    Ok(result)
}

#[tauri::command]
pub async fn config_reset_path(
    app: AppHandle,
    manager: State<'_, ConfigManager>,
    kind: ConfigDocumentKind,
    scope: Option<ConfigScope>,
    path: String,
    expected_etag: String,
) -> Result<ConfigPatchResult, ConfigApiError> {
    let result = manager
        .reset_path(
            kind,
            scope.unwrap_or_default(),
            path,
            expected_etag,
            ConfigChangeSource::UserInterface,
        )
        .await?;
    emit_patch_events(&app, &result);
    Ok(result)
}

#[tauri::command]
pub async fn config_reload(
    app: AppHandle,
    manager: State<'_, ConfigManager>,
    kind: ConfigDocumentKind,
    scope: Option<ConfigScope>,
) -> Result<ConfigDocument, ConfigApiError> {
    let outcome = reload_config_from_disk(&manager, kind, scope.unwrap_or_default()).await?;
    if outcome.invalid {
        let _ = app.emit(EVENT_INVALID, &outcome.document);
    } else if let Some(pending) = &outcome.pending {
        let _ = app.emit(EVENT_PENDING, pending);
    } else if outcome.changed {
        let _ = app.emit(EVENT_CHANGED, &outcome.document);
    }
    if outcome.restart_required {
        let _ = app.emit(EVENT_RESTART, &outcome.document);
    }
    Ok(outcome.document)
}

async fn reload_config_from_disk(
    manager: &ConfigManager,
    kind: ConfigDocumentKind,
    scope: ConfigScope,
) -> Result<ReloadOutcome, ConfigApiError> {
    // A reload observes bytes on disk. Clicking Reload does not authorize those bytes.
    manager
        .reload(kind, scope, ConfigChangeSource::ExternalEditor)
        .await
}

#[tauri::command]
pub async fn config_open_directory(
    app: AppHandle,
    manager: State<'_, ConfigManager>,
    kind: Option<ConfigDocumentKind>,
    scope: Option<ConfigScope>,
) -> Result<String, ConfigApiError> {
    let target = match kind {
        Some(kind) => manager
            .path_for_scope(kind, &scope.unwrap_or_default())
            .await?
            .parent()
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| manager.root().to_path_buf()),
        None => manager.root().to_path_buf(),
    };
    app.opener()
        .open_path(target.to_string_lossy().to_string(), None::<&str>)
        .map_err(|error| ConfigApiError {
            code: "config.directory.open_failed".to_string(),
            message: format!("Failed to open configuration directory: {error}"),
            document: None,
            diagnostics: Vec::new(),
        })?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn config_accept_pending_change(
    app: AppHandle,
    manager: State<'_, ConfigManager>,
    id: String,
) -> Result<ConfigDocument, ConfigApiError> {
    let document = manager.accept_pending_change(&id).await?;
    let _ = app.emit(EVENT_CHANGED, &document);
    Ok(document)
}

#[tauri::command]
pub async fn config_reject_pending_change(
    app: AppHandle,
    manager: State<'_, ConfigManager>,
    id: String,
    restore_approved: bool,
) -> Result<ConfigDocument, ConfigApiError> {
    let document = manager.reject_pending_change(&id, restore_approved).await?;
    if restore_approved {
        let _ = app.emit(EVENT_CHANGED, &document);
    }
    Ok(document)
}

#[tauri::command]
pub async fn config_list_pending_changes(
    manager: State<'_, ConfigManager>,
) -> Result<Vec<PendingSensitiveConfigChange>, ConfigApiError> {
    Ok(manager.list_pending_changes().await)
}

// Agent-facing structured aliases. They intentionally use the same manager and
// therefore the same validation, ETag and approval rules as the UI.
#[tauri::command]
pub async fn config_list(
    manager: State<'_, ConfigManager>,
    project_ids: Option<Vec<String>>,
) -> Result<ConfigSnapshot, ConfigApiError> {
    manager.get_snapshot(&project_ids.unwrap_or_default()).await
}

#[tauri::command]
pub async fn config_get(
    manager: State<'_, ConfigManager>,
    kind: ConfigDocumentKind,
    scope: Option<ConfigScope>,
) -> Result<ConfigDocument, ConfigApiError> {
    manager.get_document(kind, scope.unwrap_or_default()).await
}

#[tauri::command]
pub fn config_validate(
    manager: State<'_, ConfigManager>,
    kind: ConfigDocumentKind,
    scope: Option<ConfigScope>,
    document: Value,
) -> ConfigValidationResult {
    manager.validate(kind, scope.unwrap_or_default(), &document)
}

#[tauri::command]
pub async fn config_patch(
    app: AppHandle,
    manager: State<'_, ConfigManager>,
    admission_runtime: State<'_, crate::db::chat_admission::runtime::ChatAdmissionRuntime>,
    ai_state: State<'_, crate::ai::AiState>,
    webview: tauri::Webview,
    chat_admission: Option<crate::db::chat_admission::runtime::ChatToolAdmission>,
    mut request: ConfigPatchRequest,
) -> Result<ConfigPatchResult, ConfigApiError> {
    request.source = ConfigChangeSource::Agent;
    if let Some(admission) = chat_admission {
        let admission_error = |message: String| ConfigApiError {
            code: "CHAT_ADMISSION_REFUSED".into(),
            message,
            document: None,
            diagnostics: Vec::new(),
        };
        let (reservation, work) = crate::commands::chat_admission::admit_tool(
            &admission_runtime,
            &ai_state,
            webview.label(),
            admission,
        )
        .await
        .map_err(|error| admission_error(error.message))?;
        let manager = manager.inner().clone();
        let received = reservation
            .spawn_tool(work, move |_cancel| async move {
                // The configuration owner's file transactions run to completion;
                // dropping the browser waiter never detaches this writer.
                let result = manager.apply_patch(request).await?;
                emit_patch_events(&app, &result);
                Ok::<_, ConfigApiError>(result)
            })
            .map_err(admission_error)?;
        return received.await.map_err(admission_error)?;
    }
    let result = manager.apply_patch(request).await?;
    emit_patch_events(&app, &result);
    Ok(result)
}

fn emit_patch_events(app: &AppHandle, result: &ConfigPatchResult) {
    if let Some(pending) = &result.pending_change {
        let _ = app.emit(EVENT_PENDING, pending);
    } else {
        let _ = app.emit(EVENT_CHANGED, &result.document);
    }
    if result.restart_required {
        let _ = app.emit(EVENT_RESTART, &result.document);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::JsonPatchOperation;
    use serde_json::json;

    #[tokio::test]
    async fn reload_command_keeps_external_tool_policy_change_pending() {
        let temp = tempfile::tempdir().expect("temporary config root");
        let manager = ConfigManager::initialize(temp.path().join("config"))
            .await
            .expect("config manager");
        let document = manager
            .get_document(ConfigDocumentKind::Tools, ConfigScope::User)
            .await
            .expect("tools document");
        let mut external = document.value;
        external["builtIn"] = json!({"terminal_run": false});
        std::fs::write(&document.file_path, serde_json::to_vec(&external).unwrap())
            .expect("external editor writes tools document");

        let outcome =
            reload_config_from_disk(&manager, ConfigDocumentKind::Tools, ConfigScope::User)
                .await
                .expect("reload external file");

        let pending = outcome.pending.expect("sensitive change stays pending");
        assert_eq!(pending.source, ConfigChangeSource::ExternalEditor);
        assert!(pending
            .changed_paths
            .contains(&"/builtIn/terminal_run".to_string()));
        assert!(
            manager.get_snapshot(&[]).await.unwrap().effective["tools"]["builtIn"]["terminal_run"]
                .is_null()
        );
        assert_eq!(manager.list_pending_changes().await[0].id, pending.id);
    }

    #[test]
    fn project_and_pending_documents_keep_referenced_secrets_alive() {
        let documents = vec![
            json!({
                "mcpServers": {
                    "project-server": {
                        "transport": {
                            "env": {
                                "TOKEN": "macro-secret://mcp-env/project-server/TOKEN"
                            }
                        }
                    }
                }
            }),
            json!({
                "providers": { "custom-provider": { "enabled": true } },
                "speechProviders": { "dictation": { "enabled": true } }
            }),
        ];
        let (api_keys, sessions) = referenced_secret_ids(&documents);
        assert!(api_keys.contains("mcp-env:project-server:TOKEN"));
        assert!(api_keys.contains("custom-provider"));
        assert!(sessions.contains("custom-provider"));
        assert!(api_keys.contains("speech-provider:dictation"));
        assert!(api_keys.contains("speech:dictation"));
    }

    #[test]
    fn keys_of_the_removed_web_search_are_no_longer_in_use() {
        let (api_keys, _) = referenced_secret_ids(&[json!({
            "webSearch": { "secretRef": "macro-secret://web-search/brave" }
        })]);
        assert!(!api_keys.contains("web-search:tavily"));
        assert!(!api_keys.contains("web-search:brave"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_orphan_delete_keeps_real_reference_authority_through_the_write() {
        use fs2::FileExt;
        let _serial = crate::secrets::lock_test_store();
        let directory = tempfile::tempdir().unwrap();
        crate::secrets::init(directory.path()).unwrap();
        let manager = ConfigManager::initialize(directory.path().join("config"))
            .await
            .unwrap();
        let id = build_mcp_oauth_client_secret_id("synthetic-orphan");
        crate::secrets::set_api_key(&id, "synthetic-preserved").unwrap();
        let (reached, started) = tokio::sync::oneshot::channel();
        let (release, resume) = tokio::sync::oneshot::channel();
        *ORPHAN_DELETE_PAUSE.lock().unwrap() = Some((reached, resume));
        let caller = {
            let manager = manager.clone();
            let id = id.clone();
            tokio::spawn(async move {
                delete_orphan_secret(
                    &manager,
                    DeleteOrphanSecretRequest {
                        id,
                        secret_type: "apiKey".into(),
                    },
                )
                .await
            })
        };
        tokio::time::timeout(std::time::Duration::from_secs(3), started)
            .await
            .unwrap()
            .unwrap();
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(directory.path().join("provider-secrets.lock"))
            .unwrap();
        file.lock_exclusive().unwrap();
        let before = std::fs::read(directory.path().join("provider-secrets.json")).unwrap();
        release.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while crate::secrets::policy::POLICY.pending_for_test() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        caller.abort();
        assert!(caller.await.unwrap_err().is_cancelled());
        let mut reader = Box::pin(manager.lock_mcp_runtime_configuration());
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(30), &mut reader)
                .await
                .is_err()
        );
        let mut writer = Box::pin(manager.lock_secret_references());
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(30), &mut writer)
                .await
                .is_err()
        );
        assert_eq!(
            std::fs::read(directory.path().join("provider-secrets.json")).unwrap(),
            before
        );
        FileExt::unlock(&file).unwrap();
        let guard = tokio::time::timeout(std::time::Duration::from_secs(3), reader)
            .await
            .unwrap();
        assert!(crate::secrets::get_api_key(&id).unwrap().is_none());
        drop(guard);
        drop(
            tokio::time::timeout(std::time::Duration::from_secs(3), writer)
                .await
                .unwrap(),
        );
        crate::secrets::blocking::join_test_jobs().await;
    }

    #[tokio::test]
    async fn oauth_client_secret_cleanup_counts_active_references_only() {
        let _store_guard = crate::secrets::lock_test_store();
        let temp = tempfile::tempdir().expect("temporary secret store");
        crate::secrets::init(temp.path()).expect("initialize synthetic secrets");
        let manager = ConfigManager::initialize(temp.path().join("config"))
            .await
            .expect("config manager");
        let id = build_mcp_oauth_client_secret_id("remote");
        crate::secrets::set_api_key(&id, "synthetic-client-secret").expect("store secret");
        let document = manager
            .get_document(ConfigDocumentKind::Tools, ConfigScope::User)
            .await
            .expect("tools document");
        let result = manager
            .apply_patch(ConfigPatchRequest {
                kind: ConfigDocumentKind::Tools,
                scope: ConfigScope::User,
                expected_etag: document.etag,
                patch: vec![
                    JsonPatchOperation {
                        op: "add".to_string(),
                        path: "/mcpServers".to_string(),
                        from: None,
                        value: Some(json!({
                            "remote": {
                                "transport": {
                                    "type": "streamable_http",
                                    "url": "https://mcp.example.test/mcp"
                                },
                                "authorization": {
                                    "type": "oauth",
                                    "clientId": "synthetic-client",
                                    "clientSecretRef": "macro-secret://mcp-oauth-client/remote"
                                }
                            }
                        })),
                    },
                    JsonPatchOperation {
                        op: "add".into(),
                        path: "/languageServer".into(),
                        from: None,
                        value: Some(json!({
                            "executable": "/example/language-server",
                            "arguments": ["macro-secret://mcp-oauth-client/remote"],
                        })),
                    },
                ],
                source: ConfigChangeSource::UserInterface,
            })
            .await
            .expect("configure OAuth client");
        assert!(result.pending_change.is_none());
        assert!(list_orphan_secrets(&manager)
            .await
            .expect("list")
            .is_empty());
        let error = delete_orphan_secret(
            &manager,
            DeleteOrphanSecretRequest {
                id: id.clone(),
                secret_type: "apiKey".to_string(),
            },
        )
        .await
        .expect_err("active secret must be protected");
        assert_eq!(error.code, "config.secrets.not_orphan");
        assert_eq!(
            crate::secrets::get_api_key(&id)
                .expect("retained secret")
                .as_deref(),
            Some("synthetic-client-secret")
        );

        manager
            .apply_patch(ConfigPatchRequest {
                kind: ConfigDocumentKind::Tools,
                scope: ConfigScope::User,
                expected_etag: result.document.etag,
                patch: vec![JsonPatchOperation {
                    op: "remove".to_string(),
                    path: "/mcpServers/remote".to_string(),
                    from: None,
                    value: None,
                }],
                source: ConfigChangeSource::UserInterface,
            })
            .await
            .expect("remove reference");
        let orphans = list_orphan_secrets(&manager).await.expect("list orphans");
        assert_eq!(orphans.len(), 1);
        assert_eq!(orphans[0].id, id);
        assert_eq!(orphans[0].namespace, "mcp");
        assert_eq!(
            orphans[0].secret_ref,
            "macro-secret://mcp-oauth-client/remote"
        );
        assert_eq!(
            crate::secrets::get_api_key(&id).unwrap().as_deref(),
            Some("synthetic-client-secret")
        );
        delete_orphan_secret(
            &manager,
            DeleteOrphanSecretRequest {
                id: id.clone(),
                secret_type: "apiKey".to_string(),
            },
        )
        .await
        .expect("delete orphan");
        assert!(crate::secrets::get_api_key(&id)
            .expect("deleted secret")
            .is_none());
    }
}
