use crate::config::{
    ConfigChangeSource, ConfigDocumentKind, ConfigManager, ConfigPatchRequest, ConfigScope,
    ConfigWatcherState, JsonPatchOperation,
};
use crate::core::error::{BackendError, Result};
use crate::git::GitState;
use crate::project_icon::{resolve_project_icon, ProjectIconResolutionDto};
use crate::project_path::{classify_project_path, parse_wsl_unc_path};
use crate::workspace;
use crate::workspace::metadata::{
    CreateNewProjectRepoRequest, CreateProjectRequest, DebugResetProjectReportDto,
    ImportGitRepoRequest, ProjectDto, ProjectGitFlowSettingsDto, ProjectGitSetupCommitResultDto,
    ProjectGroupDto, ProjectRegistryDiagnosticsDto, WorkspaceBootstrapDto, WorkspaceMetadataDto,
    WorkspaceMetadataRecoveryReportDto, WorkspaceProjectRegistryReconcileReportDto,
    WorkspaceReconcileProjectRegistryFromHintsRequestDto,
    WorkspaceReconcileProjectRegistryFromKnownParentsRequestDto,
    WorkspaceRecoverMissingMetadataRequestDto,
};
use crate::WorkspaceMetadataRoot;
use crate::WorkspaceRoot;
use futures::{stream, StreamExt};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Emitter, State};
use tokio::sync::{watch, Mutex};

fn to_join_error(err: tokio::task::JoinError) -> BackendError {
    BackendError::Internal {
        message: format!("Workspace task join error: {}", err),
    }
}

pub(crate) async fn resolve_metadata_root(
    workspace_path: PathBuf,
    git_state: GitState,
) -> Result<PathBuf> {
    if parse_wsl_unc_path(&workspace_path.to_string_lossy()).is_some() {
        return Err(BackendError::Git {
            message: "Macro metadata is not yet available for WSL projects.".to_string(),
        });
    }

    let workspace_path_for_fallback = workspace_path.clone();
    // Resolving the metadata root may repair or create the @macro worktree.
    // Serialize that Git transaction with every other repository mutation.
    let _repo_guard = workspace::lock_git_repository(&workspace_path).await?;
    let resolved =
        tokio::task::spawn_blocking(move || git_state.resolve_macro_metadata_root(&workspace_path))
            .await
            .map_err(to_join_error);
    match resolved {
        Ok(Ok(metadata_root)) => Ok(metadata_root),
        Ok(Err(error)) => {
            let error_message = error.to_string();
            if let Some(metadata_worktree) =
                crate::git::find_existing_macro_metadata_worktree_root(&workspace_path_for_fallback)
            {
                tracing::warn!(
                    action = "workspace_metadata_root_existing_worktree_fallback",
                    workspace_path = %workspace_path_for_fallback.display(),
                    fallback_path = %metadata_worktree.display(),
                    reason = %error_message
                );
                return Ok(metadata_worktree);
            }
            let BackendError::GitRepositoryNotFound { message } = error else {
                return Err(error);
            };
            let fallback = workspace_path_for_fallback.join(".macro");
            tracing::warn!(
                action = "workspace_metadata_root_fallback",
                workspace_path = %workspace_path_for_fallback.display(),
                fallback_path = %fallback.display(),
                reason = %message
            );
            Ok(fallback)
        }
        Err(error) => Err(error),
    }
}

#[tauri::command]
pub async fn workspace_quarantine_legacy_state_lock(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
) -> Result<String> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root = resolve_metadata_root(workspace_path, git_state.inner().clone()).await?;
    let _state_guard = workspace::lock_workspace_state(&metadata_root).await;
    tokio::task::spawn_blocking(move || {
        workspace::quarantine_legacy_workspace_state_lock(&metadata_root)
            .map(|path| path.to_string_lossy().to_string())
    })
    .await
    .map_err(to_join_error)?
}

static CONFIG_ROOT_RECONCILIATION: Mutex<()> = Mutex::const_new(());

async fn register_project_config_roots(
    workspace_path: &std::path::Path,
    workspace_metadata_root: &std::path::Path,
    git_state: GitState,
    config_manager: &ConfigManager,
    config_watcher: &ConfigWatcherState,
) -> Result<()> {
    reconcile_project_config_roots(
        workspace_path,
        Some((workspace_metadata_root, git_state)),
        config_manager,
        config_watcher,
    )
    .await
}

async fn reconcile_project_config_roots(
    workspace_path: &std::path::Path,
    legacy_mutation: Option<(&std::path::Path, GitState)>,
    config_manager: &ConfigManager,
    config_watcher: &ConfigWatcherState,
) -> Result<()> {
    // Fetch the complete registry under the reconciliation lock. A grouped-only list
    // must never evict standalone projects, nor may an older snapshot win a race.
    let _reconciliation = CONFIG_ROOT_RECONCILIATION.lock().await;
    let bootstrap = match &legacy_mutation {
        Some((metadata_root, _)) => workspace::get_bootstrap(workspace_path, metadata_root).await?,
        None => workspace::read_workspace_bootstrap(workspace_path).await?,
    };
    let projects = bootstrap.standalone_projects.into_iter().chain(
        bootstrap
            .project_groups
            .into_iter()
            .flat_map(|group| group.projects),
    );
    let mut roots = BTreeMap::new();
    let mut registry_ids = std::collections::BTreeSet::new();
    let mut errors = Vec::new();
    for project in projects {
        if parse_wsl_unc_path(&project.path).is_some() {
            continue;
        }
        registry_ids.insert(project.id.clone());
        let project_path = PathBuf::from(&project.path);
        let project_path = if project_path.is_absolute() {
            project_path
        } else {
            workspace_path.join(project_path)
        };
        if let Err(error) = config_manager
            .request_project_repository(&project.id, project_path.clone())
            .await
        {
            errors.push(format!(
                "Failed to prepare project destination {}: {}",
                project.id, error.message
            ));
        }
        if let Some(root) = config_manager.desired_project_root(&project.id).await {
            roots.insert(project.id.clone(), root);
        }
        if !project_path.is_dir() {
            // Preserve this observation before the repository can return with the
            // same identity. A later timer must not mistake it for uninterrupted use.
            if let Err(error) = config_manager
                .observe_project_root_unavailable(&project.id)
                .await
            {
                errors.push(format!(
                    "Failed to invalidate unavailable configuration for project {}: {} ({})",
                    project.id, error.message, error.code
                ));
            }
            errors.push(format!(
                "The root for project {} is missing: {}",
                project.id,
                project_path.display()
            ));
            continue;
        }
        let metadata_root = match &legacy_mutation {
            None => crate::git::find_existing_macro_metadata_worktree_root(&project_path)
                .unwrap_or_else(|| project_path.join(".macro")),
            Some((_, git_state)) => {
                match resolve_metadata_root(project_path.clone(), git_state.clone()).await {
                    Ok(root) => root,
                    Err(error) => {
                        if let Err(invalidation) = config_manager
                            .defer_project_repository_resolution(&project.id)
                            .await
                        {
                            errors.push(format!(
                                "Failed to invalidate configuration for project {}: {}",
                                project.id, invalidation.message
                            ));
                        }
                        roots.remove(&project.id);
                        errors.push(format!(
                            "Failed to resolve configuration for project {}: {error}",
                            project.id
                        ));
                        continue;
                    }
                }
            }
        };
        let config_root = metadata_root
            .join("projects")
            .join(&project.id)
            .join("config");
        let initialize_git_config =
            legacy_mutation.is_some() && !config_root.join("git.json").exists();
        let registration = if legacy_mutation.is_some() {
            config_manager
                .register_project_root(&project.id, metadata_root)
                .await
        } else if !matches!(
            config_root.symlink_metadata(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        ) {
            config_manager
                .observe_project_root(&project.id, metadata_root)
                .await
        } else {
            // Startup can still supply project-scoped defaults and persist local
            // configuration for a registered project with no legacy config.
            config_manager
                .register_project_root(
                    &project.id,
                    config_manager.root().join(".runtime").join("workspace"),
                )
                .await
        };
        match registration {
            Ok(config_root) => {
                if initialize_git_config {
                    let detection = workspace::detect_project_git_flow(
                        &project_path,
                        Some(project.path.as_str()),
                    );
                    let state = if detection.repo_detected && !detection.requires_confirmation {
                        "ready"
                    } else {
                        "configuration_required"
                    };
                    let mut operations = vec![JsonPatchOperation {
                        op: "add".to_string(),
                        path: "/configurationState".to_string(),
                        from: None,
                        value: Some(json!(state)),
                    }];
                    if state == "ready" {
                        if let Some(main_branch) = detection.suggested_main_branch {
                            operations.push(JsonPatchOperation {
                                op: "add".to_string(),
                                path: "/mainBranch".to_string(),
                                from: None,
                                value: Some(json!(main_branch)),
                            });
                        }
                        if let Some(base_branch) = detection.suggested_base_branch {
                            operations.push(JsonPatchOperation {
                                op: "add".to_string(),
                                path: "/baseBranch".to_string(),
                                from: None,
                                value: Some(json!(base_branch)),
                            });
                        }
                    }
                    match config_manager
                        .get_document(
                            ConfigDocumentKind::Git,
                            ConfigScope::Project {
                                project_id: project.id.clone(),
                            },
                        )
                        .await
                    {
                        Ok(document) => {
                            if let Err(error) = config_manager
                                .apply_patch(ConfigPatchRequest {
                                    kind: ConfigDocumentKind::Git,
                                    scope: ConfigScope::Project {
                                        project_id: project.id.clone(),
                                    },
                                    expected_etag: document.etag,
                                    patch: operations,
                                    source: ConfigChangeSource::UserInterface,
                                })
                                .await
                            {
                                errors.push(format!(
                                    "Failed to initialize Git configuration for project {}: {} ({})",
                                    project.id, error.message, error.code
                                ));
                                tracing::warn!(
                                    project_id = %project.id,
                                    code = %error.code,
                                    message = %error.message,
                                    "Failed to initialize detected project Git configuration"
                                );
                            }
                        }
                        Err(error) => {
                            errors.push(format!(
                                "Failed to prepare Git configuration for project {}: {} ({})",
                                project.id, error.message, error.code
                            ));
                            tracing::warn!(
                                project_id = %project.id,
                                code = %error.code,
                                message = %error.message,
                                "Failed to prepare project Git document"
                            );
                        }
                    }
                }
                roots.insert(project.id.clone(), config_root);
            }
            Err(error) => {
                // Registration may have resolved a new root before loading failed.
                if let Some(root) = config_manager.desired_project_root(&project.id).await {
                    roots.insert(project.id.clone(), root);
                }
                errors.push(format!(
                    "Failed to load configuration for project {}: {} ({})",
                    project.id, error.message, error.code
                ));
            }
        }
    }
    reconcile_loaded_project_config_roots(
        config_manager,
        config_watcher,
        roots,
        registry_ids,
        errors,
    )
    .await
}

async fn reconcile_loaded_project_config_roots(
    config_manager: &ConfigManager,
    config_watcher: &ConfigWatcherState,
    roots: BTreeMap<String, PathBuf>,
    registry_ids: std::collections::BTreeSet<String>,
    mut errors: Vec<String>,
) -> Result<()> {
    config_manager.retain_project_roots(&registry_ids).await;
    if let Err(error) = config_watcher.reconcile_project_roots(&roots) {
        errors.push(error);
    }
    if errors.is_empty() {
        config_manager.record_reconciliation_diagnostic(None).await;
        Ok(())
    } else {
        Err(BackendError::Internal {
            message: format!(
                "Configuration reconciliation incomplete: {}",
                errors.join(" ; ")
            ),
        })
    }
}

async fn unregister_project_config_root(
    project_id: &str,
    config_manager: &ConfigManager,
    config_watcher: &ConfigWatcherState,
) -> Result<()> {
    // Wait out older registry snapshots before forgetting the removed ID.
    let _reconciliation = CONFIG_ROOT_RECONCILIATION.lock().await;
    // The registry mutation has already succeeded. Forget its known ID even if
    // reading the full registry for the subsequent reconciliation fails.
    config_manager.unregister_project_root(project_id).await;
    config_watcher
        .unregister_project_root(project_id)
        .map_err(|message| BackendError::Internal { message })
}

#[allow(clippy::too_many_arguments)]
async fn reconcile_after_committed_operation(
    app: &tauri::AppHandle,
    operation: &str,
    removed_project_id: Option<&str>,
    workspace_path: &std::path::Path,
    workspace_metadata_root: &std::path::Path,
    git_state: GitState,
    config_manager: &ConfigManager,
    config_watcher: &ConfigWatcherState,
) {
    let mut errors = Vec::new();
    if let Some(project_id) = removed_project_id {
        if let Err(error) =
            unregister_project_config_root(project_id, config_manager, config_watcher).await
        {
            errors.push(error.to_string());
        }
    }
    match register_project_config_roots(
        workspace_path,
        workspace_metadata_root,
        git_state,
        config_manager,
        config_watcher,
    )
    .await
    {
        Ok(()) => errors.clear(),
        Err(error) => errors.push(error.to_string()),
    }
    let document = record_committed_reconciliation(config_manager, operation, errors).await;
    // Keep the mutation's original successful result. The existing config event
    // refreshes its separate, queryable warning diagnostic in ConfigSnapshot.
    emit_config_diagnostic(app, &document);
}

async fn record_committed_reconciliation(
    config_manager: &ConfigManager,
    operation: &str,
    errors: Vec<String>,
) -> crate::config::ConfigDocument {
    let message = (!errors.is_empty()).then(|| format!(
        "The operation '{operation}' completed and its result is retained in the registry. Configuration reconciliation encountered the following errors: {}. Do not repeat the operation; only retry reloading the configuration.",
        errors.join(" ; "),
    ));
    config_manager
        .record_reconciliation_diagnostic(message)
        .await
}

async fn load_bootstrap_with_config_diagnostic(
    workspace_path: &std::path::Path,
    metadata_root: &std::path::Path,
    git_state: GitState,
    config_manager: &ConfigManager,
    config_watcher: &ConfigWatcherState,
) -> Result<(WorkspaceBootstrapDto, crate::config::ConfigDocument)> {
    // Only the primary registry read may fail this operation. Configuration is
    // ancillary: hiding a valid registry would make the client open an empty shell.
    let bootstrap = workspace::get_bootstrap(workspace_path, metadata_root).await?;
    let message = register_project_config_roots(workspace_path, metadata_root, git_state, config_manager, config_watcher)
        .await.err().map(|error| format!(
            "The registry was read and its projects remain available. Configuration reconciliation failed: {error}. Only retry reloading the configuration."
        ));
    let diagnostic = config_manager
        .record_reconciliation_diagnostic(message)
        .await;
    Ok((bootstrap, diagnostic))
}

fn emit_config_diagnostic(app: &tauri::AppHandle, document: &crate::config::ConfigDocument) {
    if let Err(error) = app.emit("config://changed", document) {
        tracing::warn!(%error, "The configuration diagnostic remains available in the snapshot");
    }
}

#[derive(Clone, Default)]
pub struct ProjectOperationStore {
    operations: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
}

impl ProjectOperationStore {
    async fn register(&self, request_id: Option<&str>) -> Option<ProjectOperationGuard> {
        let request_id = request_id?.trim();
        if request_id.is_empty() {
            return None;
        }

        let (sender, receiver) = watch::channel(false);
        self.operations
            .lock()
            .await
            .insert(request_id.to_string(), sender);
        Some(ProjectOperationGuard {
            request_id: request_id.to_string(),
            store: self.clone(),
            receiver,
        })
    }

    async fn cancel(&self, request_id: &str) -> bool {
        let sender = self.operations.lock().await.get(request_id).cloned();
        if let Some(sender) = sender {
            let _ = sender.send(true);
            true
        } else {
            false
        }
    }

    async fn remove(&self, request_id: &str) {
        self.operations.lock().await.remove(request_id);
    }
}

pub struct ProjectOperationGuard {
    request_id: String,
    store: ProjectOperationStore,
    receiver: watch::Receiver<bool>,
}

impl ProjectOperationGuard {
    fn receiver(&self) -> watch::Receiver<bool> {
        self.receiver.clone()
    }
}

impl Drop for ProjectOperationGuard {
    fn drop(&mut self) {
        let request_id = self.request_id.clone();
        let store = self.store.clone();
        tauri::async_runtime::spawn(async move {
            store.remove(&request_id).await;
        });
    }
}

async fn observe_workspace_bootstrap(
    workspace_path: &std::path::Path,
    config_manager: &ConfigManager,
    config_watcher: &ConfigWatcherState,
) -> Result<(WorkspaceBootstrapDto, crate::config::ConfigDocument)> {
    let bootstrap = workspace::read_workspace_bootstrap(workspace_path).await?;
    let message =
        reconcile_project_config_roots(workspace_path, None, config_manager, config_watcher)
            .await
            .err()
            .map(|error| format!("Existing project configuration could not be loaded: {error}"));
    let diagnostic = config_manager
        .record_reconciliation_diagnostic(message)
        .await;
    Ok((bootstrap, diagnostic))
}

#[tauri::command]
pub async fn workspace_get_bootstrap(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
) -> Result<WorkspaceBootstrapDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let (bootstrap, diagnostic) = observe_workspace_bootstrap(
        &workspace_path,
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await?;
    emit_config_diagnostic(&app, &diagnostic);
    Ok(bootstrap)
}

#[tauri::command]
pub async fn workspace_resolve_project_icons(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    project_ids: Vec<String>,
) -> Result<Vec<ProjectIconResolutionDto>> {
    if project_ids.len() > 256 {
        return Err(BackendError::Validation(
            "At most 256 project icons can be resolved at once.".to_string(),
        ));
    }

    let workspace_path = workspace_root.inner().0.read().await.clone();
    let bootstrap = workspace::read_workspace_bootstrap(&workspace_path).await?;
    let projects_by_id = bootstrap
        .standalone_projects
        .iter()
        .chain(
            bootstrap
                .project_groups
                .iter()
                .flat_map(|group| group.projects.iter()),
        )
        .map(|project| (project.id.clone(), project.path.clone()))
        .collect::<HashMap<_, _>>();
    let mut seen = HashSet::new();
    let requested_ids = project_ids
        .into_iter()
        .map(|project_id| project_id.trim().to_string())
        .filter(|project_id| !project_id.is_empty() && seen.insert(project_id.clone()))
        .collect::<Vec<_>>();

    Ok(stream::iter(requested_ids)
        .map(|project_id| {
            let project_path = projects_by_id
                .get(&project_id)
                .map(|path| classify_project_path(&workspace_path, path));
            async move {
                let icon = match project_path {
                    Some(project_path) => match resolve_project_icon(project_path).await {
                        Ok(icon) => icon,
                        Err(error) => {
                            tracing::warn!(
                                action = "workspace_resolve_project_icon_failed",
                                project_id = %project_id,
                                error = %error
                            );
                            None
                        }
                    },
                    None => None,
                };
                ProjectIconResolutionDto { project_id, icon }
            }
        })
        .buffered(4)
        .collect::<Vec<_>>()
        .await)
}

#[tauri::command]
pub async fn workspace_list_projects(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
) -> Result<Vec<ProjectGroupDto>> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let (bootstrap, diagnostic) = load_bootstrap_with_config_diagnostic(
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await?;
    emit_config_diagnostic(&app, &diagnostic);
    Ok(bootstrap.project_groups)
}

#[tauri::command]
pub async fn workspace_get_metadata(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
) -> Result<WorkspaceMetadataDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::get_metadata(&workspace_path, &metadata_root).await
}

#[tauri::command]
pub async fn workspace_get_project_registry_diagnostics(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
) -> Result<ProjectRegistryDiagnosticsDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::get_project_registry_diagnostics(&workspace_path, &metadata_root).await
}

#[tauri::command]
pub async fn workspace_recover_missing_metadata(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    request: WorkspaceRecoverMissingMetadataRequestDto,
) -> Result<WorkspaceMetadataRecoveryReportDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let result =
        workspace::recover_missing_metadata(&workspace_path, &metadata_root, request).await?;
    reconcile_after_committed_operation(
        &app,
        "metadata restoration",
        None,
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_reconcile_project_registry_from_hints(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    request: WorkspaceReconcileProjectRegistryFromHintsRequestDto,
) -> Result<WorkspaceProjectRegistryReconcileReportDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let result =
        workspace::reconcile_project_registry_from_hints(&workspace_path, &metadata_root, request)
            .await?;
    reconcile_after_committed_operation(
        &app,
        "registry reconciliation",
        None,
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_discover_recoverable_projects(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    request: WorkspaceReconcileProjectRegistryFromKnownParentsRequestDto,
) -> Result<WorkspaceProjectRegistryReconcileReportDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let result =
        workspace::discover_recoverable_projects(&workspace_path, &metadata_root, request).await?;
    reconcile_after_committed_operation(
        &app,
        "project recovery",
        None,
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_get_active_root(workspace_root: State<'_, WorkspaceRoot>) -> Result<String> {
    let workspace_path = workspace_root.inner().read().await.clone();
    Ok(workspace_path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn workspace_cancel_project_operation(
    project_operations: State<'_, ProjectOperationStore>,
    request_id: String,
) -> Result<bool> {
    Ok(project_operations.cancel(&request_id).await)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn workspace_create_project(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    project_operations: State<'_, ProjectOperationStore>,
    name: String,
    description: String,
    group_id: Option<String>,
    group_name: Option<String>,
    path: Option<String>,
    git_flow_settings: Option<ProjectGitFlowSettingsDto>,
    direct_edit: Option<bool>,
    request_id: Option<String>,
) -> Result<ProjectDto> {
    let trace_request_id = request_id.as_deref().unwrap_or("uncorrelated").to_string();
    tracing::info!(
        action = "project_create_command_started",
        operation = "create_project",
        request_id = %trace_request_id
    );
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let operation = project_operations.register(request_id.as_deref()).await;
    let request = CreateProjectRequest {
        name,
        description,
        group_id,
        group_name,
        path,
        git_flow_settings,
        direct_edit: direct_edit.unwrap_or(false),
    };

    let result = workspace::create_project_with_cancel(
        &workspace_path,
        &metadata_root,
        request,
        operation.as_ref().map(ProjectOperationGuard::receiver),
    )
    .await;
    match &result {
        Ok(project) => tracing::info!(
            action = "project_create_command_succeeded",
            operation = "create_project",
            request_id = %trace_request_id,
            project_id = %project.id
        ),
        Err(error) => tracing::warn!(
            action = "project_create_command_failed",
            operation = "create_project",
            request_id = %trace_request_id,
            error = %error
        ),
    }
    if result.is_ok() {
        reconcile_after_committed_operation(
            &app,
            "project creation",
            None,
            &workspace_path,
            &metadata_root,
            git_state.inner().clone(),
            config_manager.inner(),
            config_watcher.inner(),
        )
        .await;
    }
    result
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn workspace_create_new_project_repo(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    project_operations: State<'_, ProjectOperationStore>,
    repo_name: String,
    parent_path: String,
    folder_name: String,
    group_id: Option<String>,
    group_name: Option<String>,
    git_flow_settings: Option<ProjectGitFlowSettingsDto>,
    request_id: Option<String>,
) -> Result<ProjectGitSetupCommitResultDto> {
    let trace_request_id = request_id.as_deref().unwrap_or("uncorrelated").to_string();
    tracing::info!(
        action = "project_create_command_started",
        operation = "create_new_project_repo",
        request_id = %trace_request_id
    );
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let operation = project_operations.register(request_id.as_deref()).await;
    let request = CreateNewProjectRepoRequest {
        repo_name,
        parent_path,
        folder_name,
        group_id,
        group_name,
        git_flow_settings,
    };

    let result = workspace::create_new_project_repo_with_cancel(
        &workspace_path,
        &metadata_root,
        request,
        operation.as_ref().map(ProjectOperationGuard::receiver),
    )
    .await;
    match &result {
        Ok(result) => tracing::info!(
            action = "project_create_command_succeeded",
            operation = "create_new_project_repo",
            request_id = %trace_request_id,
            project_id = %result.project.id
        ),
        Err(error) => tracing::warn!(
            action = "project_create_command_failed",
            operation = "create_new_project_repo",
            request_id = %trace_request_id,
            error = %error
        ),
    }
    if result.is_ok() {
        reconcile_after_committed_operation(
            &app,
            "repository creation",
            None,
            &workspace_path,
            &metadata_root,
            git_state.inner().clone(),
            config_manager.inner(),
            config_watcher.inner(),
        )
        .await;
    }
    result
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn workspace_import_git_repo(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    git_url: String,
    project_name: String,
    branch: String,
    group_id: Option<String>,
    group_name: Option<String>,
    path: Option<String>,
    git_flow_settings: Option<ProjectGitFlowSettingsDto>,
) -> Result<ProjectDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let request = ImportGitRepoRequest {
        git_url,
        project_name,
        branch,
        group_id,
        group_name,
        path,
        git_flow_settings,
    };

    let result = workspace::import_git_repo(&workspace_path, &metadata_root, request).await?;
    reconcile_after_committed_operation(
        &app,
        "repository import",
        None,
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_rename_project_group(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    group_id: String,
    name: String,
) -> Result<ProjectGroupDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::rename_project_group(&workspace_path, &metadata_root, &group_id, &name).await
}

#[tauri::command]
pub async fn workspace_create_project_group(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    name: String,
    project_ids: Vec<String>,
) -> Result<Vec<ProjectGroupDto>> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let result =
        workspace::create_project_group(&workspace_path, &metadata_root, &name, &project_ids)
            .await?;
    reconcile_after_committed_operation(
        &app,
        "group creation",
        None,
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_move_project_to_group(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    project_id: String,
    group_id: Option<String>,
) -> Result<Vec<ProjectGroupDto>> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let result = workspace::move_project_to_group(
        &workspace_path,
        &metadata_root,
        &project_id,
        group_id.as_deref(),
    )
    .await?;
    reconcile_after_committed_operation(
        &app,
        "project move",
        None,
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_rename_project(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    project_id: String,
    name: String,
) -> Result<ProjectDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::rename_project(&workspace_path, &metadata_root, &project_id, &name).await
}

#[tauri::command]
pub async fn workspace_archive_project_group(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    group_id: String,
) -> Result<ProjectGroupDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::archive_project_group(&workspace_path, &metadata_root, &group_id).await
}

#[tauri::command]
pub async fn workspace_archive_project(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    project_id: String,
) -> Result<ProjectDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::archive_project(&workspace_path, &metadata_root, &project_id).await
}

#[tauri::command]
pub async fn workspace_restore_project_group(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    group_id: String,
) -> Result<ProjectGroupDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::restore_project_group(&workspace_path, &metadata_root, &group_id).await
}

#[tauri::command]
pub async fn workspace_restore_project(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    project_id: String,
) -> Result<ProjectDto> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::restore_project(&workspace_path, &metadata_root, &project_id).await
}

#[tauri::command]
pub async fn workspace_remove_project_group(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    group_id: String,
) -> Result<Vec<ProjectGroupDto>> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let result =
        workspace::remove_project_group(&workspace_path, &metadata_root, &group_id).await?;
    reconcile_after_committed_operation(
        &app,
        "dissolution du groupe",
        None,
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_close_project(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    project_id: String,
) -> Result<Vec<ProjectGroupDto>> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let result = workspace::close_project(&workspace_path, &metadata_root, &project_id).await?;
    reconcile_after_committed_operation(
        &app,
        "retrait du projet",
        Some(&project_id),
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_remove_project(
    app: tauri::AppHandle,
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    config_manager: State<'_, ConfigManager>,
    config_watcher: State<'_, ConfigWatcherState>,
    project_id: String,
) -> Result<Vec<ProjectGroupDto>> {
    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    let result = workspace::remove_project(&workspace_path, &metadata_root, &project_id).await?;
    reconcile_after_committed_operation(
        &app,
        "retrait du projet",
        Some(&project_id),
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        config_manager.inner(),
        config_watcher.inner(),
    )
    .await;
    Ok(result)
}

#[tauri::command]
pub async fn workspace_debug_reset_project(
    workspace_root: State<'_, WorkspaceMetadataRoot>,
    git_state: State<'_, GitState>,
    project_id: String,
    force: Option<bool>,
) -> Result<DebugResetProjectReportDto> {
    if !cfg!(debug_assertions) {
        return Err(BackendError::Validation(
            "Project debug reset is only available in debug builds.".to_string(),
        ));
    }

    let workspace_path = workspace_root.inner().0.read().await.clone();
    let metadata_root =
        resolve_metadata_root(workspace_path.clone(), git_state.inner().clone()).await?;
    workspace::debug_reset_project(
        &workspace_path,
        &metadata_root,
        git_state.inner().clone(),
        &project_id,
        force.unwrap_or(false),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn startup_test_repo(path: &std::path::Path) -> git2::Repository {
        let repo = git2::Repository::init(path).unwrap();
        let signature = git2::Signature::now("Macro Tests", "macro@example.invalid").unwrap();
        {
            let tree = repo
                .find_tree(repo.index().unwrap().write_tree().unwrap())
                .unwrap();
            repo.commit(
                Some("HEAD"),
                &signature,
                &signature,
                "Initial commit",
                &tree,
                &[],
            )
            .unwrap();
        }
        repo
    }

    #[tokio::test]
    async fn startup_observation_accepts_git_and_non_git_workspaces_without_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let git_workspace = temp.path().join("git-workspace");
        let direct_workspace = temp.path().join("direct-workspace");
        let repo = startup_test_repo(&git_workspace);
        std::fs::create_dir(&direct_workspace).unwrap();
        let config_root = temp.path().join("app-config");
        let manager = ConfigManager::initialize(config_root.clone())
            .await
            .unwrap();
        let watcher = Arc::new(crate::config::ConfigWatcher::for_test(manager.root()));

        for workspace_path in [&git_workspace, &direct_workspace] {
            let (bootstrap, _) = observe_workspace_bootstrap(workspace_path, &manager, &watcher)
                .await
                .unwrap();
            assert!(bootstrap.standalone_projects.is_empty());
            assert!(bootstrap.project_groups.is_empty());
            assert!(!workspace_path.join(".macro").exists());
        }
        assert!(repo.find_reference("refs/heads/@macro").is_err());
        assert!(repo.worktrees().unwrap().is_empty());
        assert!(crate::git::find_existing_macro_metadata_worktree_root(&git_workspace).is_none());
        assert!(config_root.join("runtime.json").is_file());
        assert!(config_root.join("tools.json").is_file());
    }

    #[tokio::test]
    async fn startup_observation_recovers_the_registry_from_the_local_macro_tip() {
        let temp = tempfile::tempdir().unwrap();
        let workspace_path = temp.path().join("workspace");
        let repo = startup_test_repo(&workspace_path);
        let project_path = temp.path().join("app");
        std::fs::create_dir_all(&project_path).unwrap();
        let project: ProjectDto = serde_json::from_value(json!({
            "id": "project-app", "name": "Application", "path": "../app",
            "created_at": "2026-01-01T00:00:00Z", "status": "active",
            "directEdit": true,
            "metadata": {"description": "Source application", "tags": [], "team_members": [], "api_contracts": [], "dependencies": []}
        })).unwrap();
        let state = workspace::metadata::WorkspaceState {
            standalone_projects: vec![project],
            current_plan: Some(
                serde_json::from_value(json!({
                    "id": "plan", "description": "Previous work", "status": "Validated",
                    "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
                    "project_ids": ["project-app"], "tasks": [{"id": "task", "status": "Pending"}]
                }))
                .unwrap(),
            ),
            ..Default::default()
        };
        let macro_ref = "refs/heads/@macro";
        let mut nested = repo.treebuilder(None).unwrap();
        let registry = repo.blob(&serde_json::to_vec(&state).unwrap()).unwrap();
        nested.insert("workspace.json", registry, 0o100644).unwrap();
        let mut root = repo.treebuilder(None).unwrap();
        root.insert(".macro", nested.write().unwrap(), 0o040000)
            .unwrap();
        let tree = repo.find_tree(root.write().unwrap()).unwrap();
        let signature = git2::Signature::now("Macro Tests", "macro@example.invalid").unwrap();
        let tip = repo
            .commit(
                Some(macro_ref),
                &signature,
                &signature,
                "Metadata",
                &tree,
                &[],
            )
            .unwrap();

        let bootstrap = workspace::read_workspace_bootstrap(&workspace_path)
            .await
            .unwrap();
        let project = &bootstrap.standalone_projects[0];
        assert_eq!(project.id, "project-app");
        assert_eq!(project.path, "../app");
        assert!(project.direct_edit);
        assert_eq!(project.metadata.description, "Source application");
        assert_eq!(repo.refname_to_id(macro_ref).unwrap(), tip);
        assert!(repo.worktrees().unwrap().is_empty());
        assert!(!workspace_path.join(".macro").exists());
        assert!(!repo
            .path()
            .join(crate::git::MACRO_WORKTREE_DIR_NAME)
            .exists());
    }

    #[tokio::test]
    async fn startup_observation_uses_legacy_registry_and_config_without_repairing_them() {
        let temp = tempfile::tempdir().unwrap();
        let workspace_path = temp.path().join("workspace");
        let project_path = temp.path().join("project");
        let repo = startup_test_repo(&project_path);
        let registry = workspace_path.join(".macro");
        let project_config = project_path.join(".macro/projects/project/config");
        std::fs::create_dir_all(&registry).unwrap();
        std::fs::create_dir_all(&project_config).unwrap();
        let project: ProjectDto = serde_json::from_value(json!({
            "id": "project", "name": "project", "path": project_path,
            "created_at": "2026-01-01T00:00:00Z", "status": "active",
            "metadata": {"description": "", "tags": [], "team_members": [], "api_contracts": [], "dependencies": []}
        })).unwrap();
        let state = workspace::metadata::WorkspaceState {
            standalone_projects: vec![project],
            ..Default::default()
        };
        let backup = serde_json::to_vec(&state).unwrap();
        std::fs::write(registry.join("workspace.json.bak"), &backup).unwrap();
        let tools = br#"{"schemaVersion":1}"#;
        std::fs::write(project_config.join("tools.json"), tools).unwrap();

        let manager = ConfigManager::initialize(temp.path().join("app-config"))
            .await
            .unwrap();
        let watcher = Arc::new(crate::config::ConfigWatcher::for_test(manager.root()));
        let (bootstrap, _) = observe_workspace_bootstrap(&workspace_path, &manager, &watcher)
            .await
            .unwrap();
        assert_eq!(bootstrap.standalone_projects[0].id, "project");
        let snapshot = manager
            .get_loaded_snapshot(&["project".into()])
            .await
            .unwrap();
        assert!(snapshot.documents.iter().any(|document| {
            document.kind == ConfigDocumentKind::Tools
                && matches!(&document.scope, ConfigScope::Project { project_id } if project_id == "project")
        }));
        for outcome in manager
            .reload_all_changed(ConfigChangeSource::ExternalEditor)
            .await
        {
            outcome.unwrap();
        }

        assert!(!registry.join("workspace.json").exists());
        assert_eq!(
            std::fs::read(registry.join("workspace.json.bak")).unwrap(),
            backup
        );
        assert_eq!(
            std::fs::read(project_config.join("tools.json")).unwrap(),
            tools
        );
        assert_eq!(std::fs::read_dir(&project_config).unwrap().count(), 1);
        assert!(repo.find_reference("refs/heads/@macro").is_err());
        assert!(repo.worktrees().unwrap().is_empty());
    }

    #[tokio::test]
    async fn valid_registry_payload_survives_a_missing_config_root_but_primary_read_errors_fail() {
        let temp = tempfile::tempdir().unwrap();
        let workspace_path = temp.path().join("workspace");
        let metadata = workspace_path.join(".macro");
        std::fs::create_dir_all(&metadata).unwrap();
        let make_project = |id: &str| {
            let path = temp.path().join(id);
            std::fs::create_dir(&path).unwrap();
            serde_json::from_value::<ProjectDto>(json!({
                "id": id, "name": id, "mountName": id, "path": path,
                "created_at": "2026-01-01T00:00:00Z", "status": "active",
                "metadata": {"description": "", "tags": [], "team_members": [], "api_contracts": [], "dependencies": []}
            })).unwrap()
        };
        let healthy = make_project("healthy");
        let missing = make_project("missing");
        std::fs::remove_dir(&missing.path).unwrap();
        let state = workspace::metadata::WorkspaceState {
            standalone_projects: vec![healthy.clone(), missing],
            ..Default::default()
        };
        std::fs::write(
            metadata.join("workspace.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        let manager = ConfigManager::initialize(temp.path().join("global"))
            .await
            .unwrap();
        let watcher = Arc::new(crate::config::ConfigWatcher::for_test(manager.root()));
        let (bootstrap, diagnostic) = load_bootstrap_with_config_diagnostic(
            &workspace_path,
            &metadata,
            GitState::new(),
            &manager,
            &watcher,
        )
        .await
        .expect("a configuration failure must not hide the valid registry");
        assert!(bootstrap
            .standalone_projects
            .iter()
            .any(|project| project.id == healthy.id));
        assert_eq!(bootstrap.standalone_projects.len(), 2);
        assert!(diagnostic
            .diagnostics
            .iter()
            .any(|entry| entry.message.contains("missing")
                && entry.message.contains("projects remain available")));
        assert!(manager.get_snapshot(&[healthy.id]).await.is_ok());
        assert_eq!(watcher.subscribed_project_roots().len(), 1);
        let corrupt_metadata = temp.path().join("corrupt-metadata");
        std::fs::create_dir(&corrupt_metadata).unwrap();
        std::fs::write(corrupt_metadata.join("workspace.json"), "{invalid").unwrap();
        assert!(load_bootstrap_with_config_diagnostic(
            &workspace_path,
            &corrupt_metadata,
            GitState::new(),
            &manager,
            &watcher
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn committed_operation_warning_is_queryable_without_turning_it_into_a_failure() {
        let temp = tempfile::tempdir().unwrap();
        let manager = ConfigManager::initialize(temp.path().join("global"))
            .await
            .unwrap();
        let document = record_committed_reconciliation(
            &manager,
            "project creation",
            vec!["watch limit".into()],
        )
        .await;
        let diagnostic = &document.diagnostics[0];
        assert_eq!(diagnostic.code, "config.project.reconciliation_incomplete");
        assert!(diagnostic
            .message
            .contains("result is retained in the registry"));
        assert!(diagnostic.message.contains("Do not repeat the operation"));
        assert!(diagnostic.message.contains("watch limit"));
        assert_eq!(
            manager.get_snapshot(&[]).await.unwrap().diagnostics.len(),
            1
        );
        assert!(!document.invalid);
        record_committed_reconciliation(&manager, "rechargement de la configuration", Vec::new())
            .await;
        assert!(manager
            .get_snapshot(&[])
            .await
            .unwrap()
            .diagnostics
            .is_empty());
    }

    #[tokio::test]
    async fn config_watch_error_propagates_and_removal_survives_failed_registry_read() {
        let temp = tempfile::tempdir().unwrap();
        let manager = ConfigManager::initialize(temp.path().join("global"))
            .await
            .unwrap();
        let watcher = Arc::new(crate::config::ConfigWatcher::for_test(manager.root()));
        let root = manager
            .register_project_root("project", temp.path().join("metadata"))
            .await
            .unwrap();
        // Model a root disappearing between manager registration and watcher installation.
        std::fs::remove_dir(&root).unwrap();
        let error = reconcile_loaded_project_config_roots(
            &manager,
            &watcher,
            BTreeMap::from([("project".into(), root.clone())]),
            std::collections::BTreeSet::from(["project".into()]),
            Vec::new(),
        )
        .await
        .expect_err("watch failure must reach the caller");
        assert!(error
            .to_string()
            .contains("Configuration reconciliation incomplete"));
        std::fs::create_dir(&root).unwrap();
        watcher.watch_project_root("project", &root).unwrap();
        assert_eq!(watcher.subscribed_project_roots(), vec![root.clone()]);
        let retained_file = root.join("retained.json");
        std::fs::write(&retained_file, "{}").unwrap();
        unregister_project_config_root("project", &manager, &watcher)
            .await
            .unwrap();
        let invalid_metadata = temp.path().join("invalid-metadata");
        std::fs::create_dir(&invalid_metadata).unwrap();
        std::fs::write(invalid_metadata.join("workspace.json"), "{invalid").unwrap();
        assert!(register_project_config_roots(
            temp.path(),
            &invalid_metadata,
            GitState::new(),
            &manager,
            &watcher
        )
        .await
        .is_err());
        assert!(watcher.subscribed_project_roots().is_empty());
        assert!(manager.get_snapshot(&["project".into()]).await.is_err());
        assert_eq!(std::fs::read_to_string(retained_file).unwrap(), "{}");
    }

    #[tokio::test]
    async fn config_git_initialization_failure_keeps_registry_and_exposes_diagnostic() {
        let temp = tempfile::tempdir().unwrap();
        let workspace_path = temp.path().join("workspace");
        let metadata = workspace_path.join(".macro");
        let project_path = temp.path().join("project");
        std::fs::create_dir_all(&metadata).unwrap();
        std::fs::create_dir_all(&project_path).unwrap();
        let project: ProjectDto = serde_json::from_value(json!({
            "id": "project", "name": "project", "path": project_path,
            "created_at": "2026-01-01T00:00:00Z", "status": "active",
            "metadata": {"description": "", "tags": [], "team_members": [], "api_contracts": [], "dependencies": []}
        })).unwrap();
        let state = workspace::metadata::WorkspaceState {
            standalone_projects: vec![project],
            ..Default::default()
        };
        std::fs::write(
            metadata.join("workspace.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        let git = GitState::new();
        let project_metadata = resolve_metadata_root(project_path, git.clone())
            .await
            .unwrap();
        let config_root = project_metadata.join("projects/project/config");
        std::fs::create_dir_all(config_root.join("git.json.lock")).unwrap();
        let manager = ConfigManager::initialize(temp.path().join("global"))
            .await
            .unwrap();
        let watcher = Arc::new(crate::config::ConfigWatcher::for_test(manager.root()));
        let (bootstrap, diagnostic) = load_bootstrap_with_config_diagnostic(
            &workspace_path,
            &metadata,
            git,
            &manager,
            &watcher,
        )
        .await
        .unwrap();
        assert_eq!(bootstrap.standalone_projects.len(), 1);
        assert!(diagnostic
            .diagnostics
            .iter()
            .any(|entry| entry.message.contains("Git") && entry.message.contains("project")));
        assert_eq!(
            watcher.subscribed_project_roots(),
            vec![config_root.canonicalize().unwrap()]
        );
    }

    #[tokio::test]
    async fn config_failed_initial_load_keeps_root_for_automatic_retry() {
        let temp = tempfile::tempdir().unwrap();
        let workspace_path = temp.path().join("workspace");
        let metadata = workspace_path.join(".macro");
        let project_path = temp.path().join("project");
        std::fs::create_dir_all(&metadata).unwrap();
        std::fs::create_dir_all(&project_path).unwrap();
        let project: ProjectDto = serde_json::from_value(json!({
            "id": "project", "name": "project", "path": project_path,
            "created_at": "2026-01-01T00:00:00Z", "status": "active",
            "metadata": {"description": "", "tags": [], "team_members": [], "api_contracts": [], "dependencies": []}
        })).unwrap();
        let state = workspace::metadata::WorkspaceState {
            standalone_projects: vec![project],
            ..Default::default()
        };
        std::fs::write(
            metadata.join("workspace.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        let git = GitState::new();
        let project_metadata = resolve_metadata_root(project_path, git.clone())
            .await
            .unwrap();
        let config_root = project_metadata.join("projects/project/config");
        std::fs::create_dir_all(config_root.join("tools.json")).unwrap();
        let manager = ConfigManager::initialize(temp.path().join("global"))
            .await
            .unwrap();
        let watcher = Arc::new(crate::config::ConfigWatcher::for_test(manager.root()));
        let (bootstrap, diagnostic) = load_bootstrap_with_config_diagnostic(
            &workspace_path,
            &metadata,
            git,
            &manager,
            &watcher,
        )
        .await
        .unwrap();
        assert_eq!(bootstrap.standalone_projects.len(), 1);
        assert!(diagnostic
            .diagnostics
            .iter()
            .any(|entry| entry.message.contains("Failed to load")
                && entry.message.contains("project")));
        assert_eq!(
            watcher.subscribed_project_roots(),
            vec![config_root.canonicalize().unwrap()]
        );
        std::fs::remove_dir(config_root.join("tools.json")).unwrap();
        std::fs::write(config_root.join("tools.json"), r#"{"schemaVersion":1}"#).unwrap();
        let (changed, errors) = manager.refresh_project_roots().await;
        assert!(changed);
        assert!(errors.is_empty(), "{errors:?}");
        assert!(manager.get_snapshot(&["project".to_string()]).await.is_ok());
    }

    #[tokio::test]
    async fn config_unresolved_destination_preserves_bootstrap_and_blocks_old_root() {
        let temp = tempfile::tempdir().unwrap();
        let workspace_path = temp.path().join("workspace");
        let metadata = workspace_path.join(".macro");
        let project_path = temp.path().join("project");
        std::fs::create_dir_all(&metadata).unwrap();
        std::fs::create_dir_all(&project_path).unwrap();
        let project: ProjectDto = serde_json::from_value(json!({
            "id": "project", "name": "project", "path": project_path,
            "created_at": "2026-01-01T00:00:00Z", "status": "active",
            "metadata": {"description": "", "tags": [], "team_members": [], "api_contracts": [], "dependencies": []}
        })).unwrap();
        let state = workspace::metadata::WorkspaceState {
            standalone_projects: vec![project],
            ..Default::default()
        };
        std::fs::write(
            metadata.join("workspace.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        let git = GitState::new();
        let project_metadata = resolve_metadata_root(project_path, git.clone())
            .await
            .unwrap();
        let config_root = project_metadata.join("projects/project/config");
        std::fs::create_dir_all(config_root.parent().unwrap()).unwrap();
        std::fs::write(&config_root, b"not a directory").unwrap();
        let manager = ConfigManager::initialize(temp.path().join("global"))
            .await
            .unwrap();
        manager
            .register_project_root("project", temp.path().join("old-metadata"))
            .await
            .unwrap();
        let original = config_manager_test_pending(&manager, "project").await;
        let watcher = Arc::new(crate::config::ConfigWatcher::for_test(manager.root()));
        let (bootstrap, diagnostic) = load_bootstrap_with_config_diagnostic(
            &workspace_path,
            &metadata,
            git,
            &manager,
            &watcher,
        )
        .await
        .unwrap();
        assert_eq!(bootstrap.standalone_projects.len(), 1);
        assert!(diagnostic
            .diagnostics
            .iter()
            .any(|entry| entry.message.contains("Failed to load")
                && entry.message.contains("project")));
        assert!(watcher.subscribed_project_roots().is_empty());
        assert_eq!(
            watcher.desired_project_roots().get("project"),
            Some(&config_root)
        );
        assert!(manager.get_snapshot(&["project".into()]).await.is_err());
        assert!(manager.accept_pending_change(&original.id).await.is_err());
        std::fs::remove_file(&config_root).unwrap();
        let (changed, errors) = manager.refresh_project_roots().await;
        assert!(changed);
        assert!(errors.is_empty(), "{errors:?}");
        assert!(manager.get_snapshot(&["project".to_string()]).await.is_ok());
        assert!(manager.accept_pending_change(&original.id).await.is_err());
    }

    async fn config_manager_test_pending(
        manager: &ConfigManager,
        project_id: &str,
    ) -> crate::config::PendingSensitiveConfigChange {
        let scope = ConfigScope::Project {
            project_id: project_id.into(),
        };
        let document = manager
            .get_document(ConfigDocumentKind::Tools, scope.clone())
            .await
            .unwrap();
        manager
            .apply_patch(ConfigPatchRequest {
                kind: ConfigDocumentKind::Tools,
                scope,
                expected_etag: document.etag,
                patch: vec![JsonPatchOperation {
                    op: "add".into(),
                    path: "/riskLevel".into(),
                    from: None,
                    value: Some(json!("strict")),
                }],
                source: ConfigChangeSource::Agent,
            })
            .await
            .unwrap()
            .pending_change
            .unwrap()
    }

    #[tokio::test]
    async fn config_roots_reconcile_complete_registry_and_preserve_removed_files() {
        let temp = tempfile::tempdir().unwrap();
        let workspace_path = temp.path().join("workspace");
        let metadata = workspace_path.join(".macro");
        std::fs::create_dir_all(&metadata).unwrap();
        let global = temp.path().join("global");
        let manager = ConfigManager::initialize(global.clone()).await.unwrap();
        let watcher = Arc::new(crate::config::ConfigWatcher::for_test(&global));
        let make_project = |id: &str| {
            let path = temp.path().join(id);
            std::fs::create_dir_all(&path).unwrap();
            serde_json::from_value::<ProjectDto>(json!({
                "id": id, "name": id, "path": path, "created_at": "2026-01-01T00:00:00Z", "status": "active",
                "metadata": {"description": "", "tags": [], "team_members": [], "api_contracts": [], "dependencies": []}
            })).unwrap()
        };
        let standalone = make_project("standalone");
        let grouped = make_project("grouped");
        let grouped_peer = make_project("grouped-peer");
        let state = workspace::metadata::WorkspaceState {
            standalone_projects: vec![standalone.clone()],
            project_groups: vec![ProjectGroupDto {
                id: "group".into(),
                name: "group".into(),
                is_open: true,
                projects: vec![grouped.clone(), grouped_peer],
            }],
            ..Default::default()
        };
        std::fs::write(
            metadata.join("workspace.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        let git = GitState::new();
        register_project_config_roots(&workspace_path, &metadata, git.clone(), &manager, &watcher)
            .await
            .unwrap();
        for id in [&standalone.id, &grouped.id] {
            assert!(manager.get_snapshot(&[id.clone()]).await.is_ok());
        }
        let scope = ConfigScope::Project {
            project_id: standalone.id.clone(),
        };
        let config_path = manager
            .path_for_scope(ConfigDocumentKind::Git, &scope)
            .await
            .unwrap();
        let bytes = std::fs::read(&config_path).unwrap();
        let tools = config_manager_test_pending(&manager, &standalone.id).await;
        let config_root = config_path.parent().unwrap().to_path_buf();
        let unavailable_project = temp.path().join("unavailable-project");
        std::fs::rename(&standalone.path, &unavailable_project).unwrap();
        let (bootstrap, diagnostic) = load_bootstrap_with_config_diagnostic(
            &workspace_path,
            &metadata,
            git.clone(),
            &manager,
            &watcher,
        )
        .await
        .unwrap();
        assert_eq!(bootstrap.standalone_projects[0].id, standalone.id);
        assert!(!diagnostic.diagnostics.is_empty());
        assert!(manager.get_snapshot(&[grouped.id.clone()]).await.is_ok());
        assert_eq!(watcher.subscribed_project_roots().len(), 2);
        assert_eq!(
            manager.desired_project_root(&standalone.id).await,
            Some(config_root.clone())
        );
        assert_eq!(
            watcher.desired_project_roots().get(&standalone.id),
            Some(&config_root)
        );
        std::fs::rename(&unavailable_project, &standalone.path).unwrap();
        assert!(manager.accept_pending_change(&tools.id).await.is_err());
        // Recovery uses the retained desired root, without another registry read.
        let (changed, errors) = manager.refresh_project_roots().await;
        assert!(changed);
        assert!(errors.is_empty());
        assert!(manager.get_snapshot(&[standalone.id.clone()]).await.is_ok());
        assert!(manager.accept_pending_change(&tools.id).await.is_err());
        workspace::close_project(&workspace_path, &metadata, &standalone.id)
            .await
            .unwrap();
        register_project_config_roots(&workspace_path, &metadata, git.clone(), &manager, &watcher)
            .await
            .unwrap();
        assert!(manager.get_snapshot(&[standalone.id]).await.is_err());
        assert!(manager.get_snapshot(&[grouped.id.clone()]).await.is_ok());
        assert_eq!(std::fs::read(config_path).unwrap(), bytes);
        workspace::remove_project_group(&workspace_path, &metadata, "group")
            .await
            .unwrap();
        register_project_config_roots(&workspace_path, &metadata, git, &manager, &watcher)
            .await
            .unwrap();
        assert!(manager.get_snapshot(&[grouped.id]).await.is_ok());
    }
}
