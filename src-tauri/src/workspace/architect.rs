use crate::core::error::{BackendError, Result};
use crate::git::GitState;
use crate::project_path::parse_wsl_unc_path;
use futures::future::try_join_all;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tokio::fs;

#[derive(Debug, Clone)]
struct ArchitectRuntimeScope {
    scope_key: String,
    project_id: Option<String>,
    repo_path: Option<PathBuf>,
    metadata_root: PathBuf,
    source: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ArchitectPlanContentHashesDto {
    #[serde(default)]
    plan: String,
    #[serde(default)]
    chat: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ArchitectPlanConversationSnapshotDto {
    #[serde(default, rename = "conversationId")]
    conversation_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default, rename = "messageCount")]
    message_count: usize,
    #[serde(default, rename = "lastMessageAt")]
    last_message_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ArchitectPlanManifestDto {
    #[serde(default, rename = "schemaVersion")]
    schema_version: u32,
    #[serde(default, rename = "planId")]
    plan_id: String,
    #[serde(default, rename = "targetBranch")]
    target_branch: String,
    #[serde(default)]
    status: String,
    #[serde(default, rename = "expectedProjectIds")]
    expected_project_ids: Vec<String>,
    #[serde(default, rename = "contextProjectIds")]
    context_project_ids: Vec<String>,
    #[serde(default)]
    revision: i64,
    #[serde(default, rename = "updatedAt")]
    updated_at: String,
    #[serde(default, rename = "contentHashes")]
    content_hashes: ArchitectPlanContentHashesDto,
    #[serde(default)]
    conversation: ArchitectPlanConversationSnapshotDto,
}

pub(crate) fn stored_plan_branch_matches(value: &str, branch_name: &str) -> bool {
    let value = value.trim();
    if value.is_empty() {
        return true;
    }
    let value = value.replace('\\', "/");
    value
        .strip_prefix("refs/heads/")
        .unwrap_or(&value)
        .trim_matches('/')
        == branch_name
}

pub(crate) fn sanitize_id(value: &str) -> String {
    let mut result = String::with_capacity(value.len());
    let mut previous_dash = false;
    for character in value.trim().to_lowercase().chars() {
        let normalized =
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                character
            } else {
                '-'
            };
        if normalized == '-' {
            if previous_dash {
                continue;
            }
            previous_dash = true;
        } else {
            previous_dash = false;
        }
        result.push(normalized);
    }
    result.trim_matches('-').to_string()
}

fn normalize_string_vec(values: &[String]) -> Vec<String> {
    let mut deduped = Vec::new();
    let mut seen = HashSet::new();
    for value in values {
        let normalized = value.trim();
        if normalized.is_empty() {
            continue;
        }
        let owned = normalized.to_string();
        if seen.insert(owned.clone()) {
            deduped.push(owned);
        }
    }
    deduped
}

fn architect_plan_dir(metadata_root: &Path, branch_name: &str, plan_id: &str) -> PathBuf {
    metadata_root
        .join("branches")
        .join(branch_name)
        .join("plans")
        .join(plan_id)
}

async fn resolve_project_scopes_observed(
    workspace_path: &Path,
    metadata_root: &Path,
    scoped_project_ids_hint: &[String],
    state: &super::WorkspaceState,
    allow_repair: bool,
    allow_committed: bool,
) -> Result<Vec<ArchitectRuntimeScope>> {
    let mut scopes = Vec::new();
    let mut seen_scope_keys = HashSet::new();
    let normalized_scope_hint = normalize_project_id_hint(scoped_project_ids_hint);
    let scoped_project_id_set = if normalized_scope_hint.is_empty() {
        None
    } else {
        Some(
            normalized_scope_hint
                .iter()
                .cloned()
                .collect::<HashSet<_>>(),
        )
    };

    let workspace_scope_project_id =
        if normalized_scope_hint.len() == 1 && workspace_path.join(".git").exists() {
            normalized_scope_hint.first().cloned()
        } else {
            None
        };
    let workspace_scope = ArchitectRuntimeScope {
        scope_key: format!("workspace:{}", workspace_path.to_string_lossy()),
        project_id: workspace_scope_project_id,
        repo_path: Some(workspace_path.to_path_buf()),
        metadata_root: metadata_root.to_path_buf(),
        source: "workspace".to_string(),
    };
    seen_scope_keys.insert(workspace_scope.scope_key.clone());
    scopes.push(workspace_scope);

    let git_state = GitState::new();
    let project_paths =
        collect_workspace_state_project_paths(&state, scoped_project_id_set.as_ref());
    let resolved_project_scopes = try_join_all(project_paths.into_iter().map(
        |(project_id, project_path, git_setup_state)| {
            let git_state = git_state.clone();
            async move {
                if parse_wsl_unc_path(&project_path).is_some() {
                    return Ok::<_, BackendError>(Vec::new());
                }
                let resolved_repo_path = if allow_committed {
                    super::resolve_project_path(workspace_path, &project_path)
                } else {
                    PathBuf::from(project_path)
                };
                let direct_metadata_root = resolved_repo_path.join(".macro");
                let direct_scope = ArchitectRuntimeScope {
                    scope_key: format!("direct:{}", resolved_repo_path.to_string_lossy()),
                    project_id: Some(project_id.clone()),
                    repo_path: None,
                    metadata_root: direct_metadata_root.clone(),
                    source: "project".to_string(),
                };
                if git_setup_state != "ready" {
                    return Ok::<_, BackendError>(
                        if allow_repair || direct_metadata_root.is_dir() {
                            vec![direct_scope]
                        } else {
                            Vec::new()
                        },
                    );
                }
                let mut project_scopes = Vec::new();
                if direct_metadata_root.exists() {
                    project_scopes.push(direct_scope);
                }
                let _repo_guard =
                    crate::workspace::lock_git_repository(&resolved_repo_path).await?;
                let metadata_root_result = tokio::task::spawn_blocking({
                    let git_state = git_state.clone();
                    let repo_path = resolved_repo_path.clone();
                    move || {
                        if allow_repair {
                            git_state.resolve_macro_metadata_root(&repo_path)
                        } else {
                            crate::git::find_existing_macro_metadata_worktree_root(&repo_path)
                                .or_else(|| allow_committed.then(|| repo_path.join(".macro")))
                                .ok_or_else(|| {
                                    BackendError::Validation(
                                        "Execution metadata worktree is unavailable".into(),
                                    )
                                })
                        }
                    }
                })
                .await
                .map_err(|error| BackendError::Internal {
                    message: format!("Architect metadata root join error: {}", error),
                })?;
                let project_metadata_root = metadata_root_result?;
                project_scopes.push(ArchitectRuntimeScope {
                    scope_key: format!("repo:{}", resolved_repo_path.to_string_lossy()),
                    project_id: Some(project_id),
                    repo_path: Some(resolved_repo_path.clone()),
                    metadata_root: project_metadata_root,
                    source: "project".to_string(),
                });
                Ok::<_, BackendError>(project_scopes)
            }
        },
    ))
    .await?;
    for scope in resolved_project_scopes.into_iter().flatten() {
        if seen_scope_keys.insert(scope.scope_key.clone()) {
            scopes.push(scope);
        }
    }

    Ok(scopes)
}

fn collect_project_paths(
    projects: &[super::metadata::ProjectDto],
    output: &mut Vec<(String, String, String)>,
    scoped_project_id_set: Option<&HashSet<String>>,
) {
    for project in projects {
        if scoped_project_id_set
            .map(|allowed_ids| !allowed_ids.contains(project.id.trim()))
            .unwrap_or(false)
        {
            continue;
        }
        if project.path.trim().is_empty() {
            continue;
        }
        output.push((
            project.id.clone(),
            project.path.clone(),
            project.git_setup_state.clone(),
        ));
    }
}

fn collect_workspace_state_project_paths(
    state: &super::metadata::WorkspaceState,
    scoped_project_id_set: Option<&HashSet<String>>,
) -> Vec<(String, String, String)> {
    let mut project_paths = Vec::new();
    collect_project_paths(
        &state.standalone_projects,
        &mut project_paths,
        scoped_project_id_set,
    );
    for group in &state.project_groups {
        collect_project_paths(&group.projects, &mut project_paths, scoped_project_id_set);
    }
    project_paths
}

fn normalize_project_id_hint(scoped_project_ids_hint: &[String]) -> Vec<String> {
    let mut normalized = scoped_project_ids_hint
        .iter()
        .map(|project_id| project_id.trim().to_string())
        .filter(|project_id| !project_id.is_empty())
        .collect::<Vec<_>>();
    normalized.sort();
    normalized.dedup();
    normalized
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::metadata::{
        ProjectDto, ProjectGitFlowSettingsDto, ProjectGroupDto, ProjectMetadataDto, WorkspaceState,
    };
    use git2::{Repository, RepositoryInitOptions, Signature};
    use std::fs as std_fs;
    use tempfile::TempDir;

    fn project(id: &str, path: &str) -> ProjectDto {
        ProjectDto {
            id: id.to_string(),
            name: id.to_string(),
            mount_name: String::new(),
            path: path.to_string(),
            created_at: "2026-06-01T00:00:00.000Z".to_string(),
            status: "active".to_string(),
            archived_at: None,
            archived_from_status: None,
            group_archive_previous_status: None,
            group_archive_previous_archived_at: None,
            group_archive_previous_archived_from_status: None,
            git_flow_settings: ProjectGitFlowSettingsDto::default(),
            user_read_only: false,
            direct_edit: false,
            git_setup_state: "ready".to_string(),
            is_read_only: false,
            read_only_reason: None,
            path_kind: "windows".to_string(),
            wsl_distro: None,
            wsl_linux_path: None,
            metadata: ProjectMetadataDto {
                description: String::new(),
                tags: Vec::new(),
                team_members: Vec::new(),
                api_contracts: Vec::new(),
                dependencies: Vec::new(),
            },
        }
    }

    fn init_repo(path: &Path) -> Repository {
        std_fs::create_dir_all(path).expect("create repo dir");
        let mut opts = RepositoryInitOptions::new();
        opts.initial_head("main");
        let repo = Repository::init_opts(path, &opts).expect("init repo");
        std_fs::write(path.join("README.md"), "hello").expect("write readme");
        let mut index = repo.index().expect("repo index");
        index.add_path(Path::new("README.md")).expect("add readme");
        let tree_id = index.write_tree().expect("write tree");
        {
            let tree = repo.find_tree(tree_id).expect("find tree");
            let signature =
                Signature::now("Macro Test", "macro-test@example.com").expect("git signature");
            repo.commit(
                Some("HEAD"),
                &signature,
                &signature,
                "initial commit",
                &tree,
                &[],
            )
            .expect("initial commit");
        }
        repo
    }

    fn write_json<T: Serialize>(path: &Path, value: &T) {
        if let Some(parent) = path.parent() {
            std_fs::create_dir_all(parent).expect("create json parent");
        }
        std_fs::write(
            path,
            serde_json::to_string_pretty(value).expect("serialize json"),
        )
        .expect("write json");
    }

    #[test]
    fn collect_workspace_state_project_paths_includes_standalone_projects() {
        let mut state = WorkspaceState::default();
        state.standalone_projects = vec![project("project-solo", "/repos/solo")];
        state.project_groups = vec![ProjectGroupDto {
            id: "group-main".to_string(),
            name: "Main".to_string(),
            is_open: true,
            projects: vec![project("project-grouped", "/repos/grouped")],
        }];

        let paths = collect_workspace_state_project_paths(&state, None);

        assert_eq!(
            paths,
            vec![
                (
                    "project-solo".to_string(),
                    "/repos/solo".to_string(),
                    "ready".to_string(),
                ),
                (
                    "project-grouped".to_string(),
                    "/repos/grouped".to_string(),
                    "ready".to_string(),
                ),
            ]
        );
    }

    #[test]
    fn collect_workspace_state_project_paths_filters_by_scope_hint() {
        let mut state = WorkspaceState::default();
        state.standalone_projects = vec![
            project("project-solo", "/repos/solo"),
            project("project-other", "/repos/other"),
        ];
        state.project_groups = vec![ProjectGroupDto {
            id: "group-main".to_string(),
            name: "Main".to_string(),
            is_open: true,
            projects: vec![project("project-grouped", "/repos/grouped")],
        }];
        let allowed_ids = ["project-solo".to_string()]
            .into_iter()
            .collect::<HashSet<_>>();

        let paths = collect_workspace_state_project_paths(&state, Some(&allowed_ids));

        assert_eq!(
            paths,
            vec![(
                "project-solo".to_string(),
                "/repos/solo".to_string(),
                "ready".to_string(),
            )]
        );
    }

    #[test]
    fn execution_source_project_must_be_unique_and_live() {
        let mut state = WorkspaceState::default();
        state
            .standalone_projects
            .push(project("project", "/synthetic/project"));
        assert!(execution_project(&state, "project", false).is_ok());
        assert!(execution_project(&state, " project", false).is_err());
        state.standalone_projects[0].archived_at = Some("2026-01-01".into());
        assert!(execution_project(&state, "project", false).is_err());
        assert!(execution_project(&state, "project", true).is_ok());
        state.standalone_projects[0].archived_at = None;
        state
            .standalone_projects
            .push(state.standalone_projects[0].clone());
        assert!(execution_project(&state, "project", false).is_err());
        assert!(execution_project(&state, "project", true).is_err());
    }

    #[tokio::test]
    async fn execution_source_capture_does_not_recover_a_corrupt_registry() {
        let temp = TempDir::new().unwrap();
        let metadata = temp.path().join(".macro");
        std_fs::create_dir_all(&metadata).unwrap();
        std_fs::write(metadata.join("workspace.json"), b"{corrupt").unwrap();
        let backup = serde_json::to_vec(&WorkspaceState::default()).unwrap();
        std_fs::write(metadata.join("workspace.json.bak"), &backup).unwrap();
        assert!(read_execution_registry(temp.path(), &metadata, false)
            .await
            .is_err());
        assert_eq!(
            std_fs::read(metadata.join("workspace.json")).unwrap(),
            b"{corrupt"
        );
        assert_eq!(
            std_fs::read(metadata.join("workspace.json.bak")).unwrap(),
            backup
        );
    }

    #[tokio::test]
    async fn execution_source_capture_does_not_create_a_missing_metadata_worktree() {
        let temp = TempDir::new().unwrap();
        let repo_path = temp.path().join("project");
        let repo = init_repo(&repo_path);
        let mut state = WorkspaceState::default();
        let mut registered = project("project", &repo_path.to_string_lossy());
        registered.git_setup_state = "ready".into();
        state.standalone_projects.push(registered);
        let before = repo.worktrees().unwrap().len();
        assert!(crate::git::find_existing_macro_metadata_worktree_root(&repo_path).is_none());
        assert!(resolve_project_scopes_observed(
            temp.path(),
            &temp.path().join(".macro"),
            &["project".into()],
            &state,
            false,
            false,
        )
        .await
        .is_err());
        assert_eq!(repo.worktrees().unwrap().len(), before);
        assert!(crate::git::find_existing_macro_metadata_worktree_root(&repo_path).is_none());
        assert!(!repo_path.join(".macro").exists());
    }

    #[tokio::test]
    async fn execution_source_capture_checks_registered_roots_and_multi_project_membership() {
        use crate::db::agsdl_execution::dto::{EngineSourceOwner, EngineSourceRevision};
        use sha2::{Digest, Sha256};
        let temp = TempDir::new().unwrap();
        let workspace = temp.path().join("workspace-a");
        let _repo = init_repo(&workspace);
        let project_path = temp.path().join("project-b");
        std_fs::create_dir_all(&project_path).unwrap();
        let metadata_root = workspace.join(".macro");
        let project_root = project_path.join(".macro");
        let mut other = project("project-b", &project_path.to_string_lossy());
        other.git_setup_state = "not_git".into();
        other.direct_edit = true;
        let mut state = WorkspaceState::default();
        state.standalone_projects = vec![project("project-a", &workspace.to_string_lossy()), other];
        write_json(&metadata_root.join("workspace.json"), &state);
        let source = "{ \"large\":9007199254740993 }";
        let expected = EngineSourceRevision {
            owner: EngineSourceOwner {
                project_id: "project-b".into(),
                plan_id: "source-plan".into(),
                branch: "develop".into(),
            },
            revision: "3".into(),
            source_sha256: format!("{:x}", Sha256::digest(source.as_bytes())),
        };
        let workspace_plan =
            architect_plan_dir(&metadata_root, "develop", "source-plan").join("plan.json");
        let project_plan =
            architect_plan_dir(&project_root, "develop", "source-plan").join("plan.json");
        let mut plan = serde_json::json!({
            "id":"source-plan", "projectIds":["project-a"], "revision":3,
            "agsdl":{"source":source}
        });
        // A known project elsewhere cannot inherit the workspace scope's hint.
        write_json(&workspace_plan, &plan);
        assert!(matches!(
            lock_execution_source(&workspace, &metadata_root, &expected).await,
            Err(error) if error.code == "CORRELATION"
        ));
        // A legacy copy with no membership is owned only by its registered root.
        let legacy = serde_json::json!({
            "id":"source-plan", "revision":3, "agsdl":{"source":source}
        });
        write_json(&project_plan, &legacy);
        let captured = lock_execution_source(&workspace, &metadata_root, &expected)
            .await
            .unwrap();
        assert_eq!(captured.source, source);
        drop(captured);
        std_fs::remove_file(&project_plan).unwrap();
        write_json(&workspace_plan, &legacy);
        assert!(matches!(
            lock_execution_source(&workspace, &metadata_root, &expected).await,
            Err(error) if error.code == "CORRELATION"
        ));
        // normalize_plan_record makes project-a primary; project-b is still a member.
        plan["projectId"] = serde_json::json!("project-a");
        plan["projectIds"] = serde_json::json!(["project-a", "project-b"]);
        write_json(&workspace_plan, &plan);
        let captured = lock_execution_source(&workspace, &metadata_root, &expected)
            .await
            .unwrap();
        assert_eq!(captured.source, source);
        drop(captured);
        // All eligible copies must agree, including the secondary member's copy.
        write_json(&project_plan, &plan);
        let captured = lock_execution_source(&workspace, &metadata_root, &expected)
            .await
            .unwrap();
        assert_eq!(captured.source, source);
        drop(captured);
        let mut changed = plan.clone();
        changed["revision"] = serde_json::json!(4);
        write_json(&project_plan, &changed);
        assert!(matches!(
            lock_execution_source(&workspace, &metadata_root, &expected).await,
            Err(error) if error.code == "CORRELATION" && error.pointer == "source"
        ));
        // An explicit foreign membership contradicts even a registered namespace.
        plan["projectIds"] = serde_json::json!(["project-a"]);
        write_json(&project_plan, &plan);
        assert!(matches!(
            lock_execution_source(&workspace, &metadata_root, &expected).await,
            Err(error) if error.code == "CORRELATION" && error.pointer == "source.owner"
        ));
    }

    #[tokio::test]
    async fn execution_source_capture_locks_the_exact_envelope_and_rechecks_revision() {
        use crate::db::agsdl_execution::dto::{EngineSourceOwner, EngineSourceRevision};
        use sha2::{Digest, Sha256};
        let temp = TempDir::new().unwrap();
        let workspace = temp.path().join("workspace");
        let project_path = temp.path().join("project");
        let metadata_root = workspace.join(".macro");
        std_fs::create_dir_all(&project_path).unwrap();
        let mut state = WorkspaceState::default();
        let mut project = project("source-project", &project_path.to_string_lossy());
        project.git_setup_state = "not_git".into();
        project.direct_edit = true;
        state.standalone_projects = vec![project];
        write_json(&metadata_root.join("workspace.json"), &state);
        let source = "{ \"large\":9007199254740993,\"text\":\"é\\n\" }";
        let expected = EngineSourceRevision {
            owner: EngineSourceOwner {
                project_id: "source-project".into(),
                plan_id: "source-plan".into(),
                branch: "develop".into(),
            },
            revision: "3".into(),
            source_sha256: format!("{:x}", Sha256::digest(source.as_bytes())),
        };
        let canonical_root = project_path.join(".macro");
        let plan_path =
            architect_plan_dir(&canonical_root, "develop", "source-plan").join("plan.json");
        write_json(
            &plan_path,
            &serde_json::json!({"id":"source-plan","projectId":"source-project","revision":3,"agsdl":{"source":source,"editorState":{}}}),
        );
        let captured = lock_execution_source(&workspace, &metadata_root, &expected)
            .await
            .unwrap();
        assert_eq!(captured.source, source);
        let original = std_fs::read(&plan_path).unwrap();
        let file_revision = crate::fs::operations::content_revision(&original);
        let changed = serde_json::to_string(&serde_json::json!({"id":"source-plan","projectId":"source-project","revision":4,"agsdl":{"source":source}})).unwrap();
        // This is the real internal writer called by fs_write_file. It does not
        // acquire a lifecycle lease; only the shared content lock stops it.
        let writer = crate::fs::operations::write_file_internal_with_revision(
            &canonical_root,
            "branches/develop/plans/source-plan/plan.json".into(),
            changed,
            Some(true),
            Some(false),
            Some(&file_revision),
        );
        tokio::pin!(writer);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(30), &mut writer)
                .await
                .is_err()
        );
        assert_eq!(std_fs::read(&plan_path).unwrap(), original);
        drop(captured);
        let written = tokio::time::timeout(std::time::Duration::from_secs(2), writer)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(written.revision, file_revision);
        assert!(matches!(
            lock_execution_source(&workspace, &metadata_root, &expected).await,
            Err(error) if error.code == "CORRELATION" && error.pointer == "source"
        ));
        let mut wrong = expected;
        wrong.owner.project_id = "unknown-project".into();
        assert!(lock_execution_source(&workspace, &metadata_root, &wrong)
            .await
            .is_err());
    }
    #[tokio::test]
    async fn intent_scope_uses_manifest_conversation_and_historical_reads_need_no_valid_source_or_cards(
    ) {
        use crate::db::agsdl_execution::dto::EngineSourceOwner;
        use crate::db::agsdl_execution::intents::ExecutionIntentScope;
        let temp = TempDir::new().unwrap();
        let workspace = temp.path().join("workspace");
        let project_path = temp.path().join("project");
        std_fs::create_dir_all(&project_path).unwrap();
        let metadata_root = workspace.join(".macro");
        let canonical_root = project_path.join(".macro");
        let mut project = project("intent-project", &project_path.to_string_lossy());
        project.git_setup_state = "not_git".into();
        project.direct_edit = true;
        let mut state = WorkspaceState::default();
        state.standalone_projects = vec![project];
        write_json(&metadata_root.join("workspace.json"), &state);
        let scope = ExecutionIntentScope {
            owner: EngineSourceOwner {
                project_id: "intent-project".into(),
                plan_id: "intent-plan".into(),
                branch: "feature/synthetic".into(),
            },
            conversation_id: "manifest-conversation".into(),
        };
        let dir = architect_plan_dir(&canonical_root, &scope.owner.branch, &scope.owner.plan_id);
        let mut plan = serde_json::json!({"id":"intent-plan","projectId":"intent-project","revision":3,"updatedAt":"synthetic-time","conversationId":"stale-plan-conversation","agsdl":{"source":"invalid AgSDL text","display":{"cards":false}}});
        let mut manifest = serde_json::json!({"planId":"intent-plan","targetBranch":"feature/synthetic","revision":3,"updatedAt":"synthetic-time","conversation":{"conversationId":"manifest-conversation"}});
        write_json(&dir.join("plan.json"), &plan);
        write_json(&dir.join("manifest.json"), &manifest);
        let guard = lock_execution_intent_scope(&workspace, &metadata_root, &scope, None)
            .await
            .unwrap();
        assert_eq!(guard.source, "invalid AgSDL text");
        let previous = guard.revision.clone();
        let original = std_fs::read(dir.join("manifest.json")).unwrap();
        let revision = crate::fs::operations::content_revision(&original);
        let writer = crate::fs::operations::write_file_internal_with_revision(
            &canonical_root,
            "branches/feature/synthetic/plans/intent-plan/manifest.json".into(),
            serde_json::to_string(&manifest).unwrap(),
            Some(true),
            Some(false),
            Some(&revision),
        );
        tokio::pin!(writer);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(30), &mut writer)
                .await
                .is_err()
        );
        drop(guard);
        writer.await.unwrap();
        plan["revision"] = 4.into();
        plan["agsdl"]["source"] = "more edited invalid text".into();
        manifest["revision"] = 4.into();
        write_json(&dir.join("plan.json"), &plan);
        write_json(&dir.join("manifest.json"), &manifest);
        assert!(
            lock_execution_intent_scope(&workspace, &metadata_root, &scope, None)
                .await
                .is_ok()
        );
        assert!(
            matches!(lock_execution_intent_scope(&workspace,&metadata_root,&scope,Some(&previous)).await,Err(error) if error.code == "INTENT_SOURCE_CHANGED")
        );
        let mut wrong = scope.clone();
        wrong.conversation_id = "stale-plan-conversation".into();
        assert!(
            matches!(lock_execution_intent_scope(&workspace,&metadata_root,&wrong,None).await,Err(error) if error.code == "INTENT_SCOPE_INVALID")
        );
        plan["archivedAt"] = "synthetic-time".into();
        write_json(&dir.join("plan.json"), &plan);
        assert!(
            matches!(lock_execution_intent_scope(&workspace,&metadata_root,&scope,None).await,Err(error) if error.code == "INTENT_SCOPE_INVALID")
        );
        plan.as_object_mut().unwrap().remove("archivedAt");
        manifest["conversation"] = serde_json::json!({});
        plan["conversationId"] = "manifest-conversation".into();
        write_json(&dir.join("plan.json"), &plan);
        write_json(&dir.join("manifest.json"), &manifest);
        assert!(
            lock_execution_intent_scope(&workspace, &metadata_root, &scope, None)
                .await
                .is_ok()
        );
        state.standalone_projects[0].archived_at = Some("synthetic-time".into());
        write_json(&metadata_root.join("workspace.json"), &state);
        assert!(
            matches!(lock_execution_intent_scope(&workspace,&metadata_root,&scope,None).await,Err(error) if error.code == "INTENT_SCOPE_INVALID")
        );
    }
}

/// Native execution capture reads the authored string directly, never through PlanDto Value.
/// The caller is the native capture authority and supplies trusted workspace roots.
#[allow(dead_code)]
pub(crate) async fn lock_execution_source(
    workspace_path: &Path,
    metadata_root: &Path,
    expected: &crate::db::agsdl_execution::dto::EngineSourceRevision,
) -> crate::db::agsdl_execution::Result<LockedExecutionSource> {
    lock_execution_source_owner(
        workspace_path,
        metadata_root,
        &expected.owner,
        Some(expected),
    )
    .await
}

async fn read_execution_registry(
    workspace_path: &Path,
    metadata_root: &Path,
    allow_committed: bool,
) -> crate::db::agsdl_execution::Result<super::WorkspaceState> {
    use crate::db::agsdl_execution::failure;
    if allow_committed && metadata_root_absent(metadata_root) {
        let workspace = workspace_path.to_path_buf();
        return tokio::task::spawn_blocking(move || {
            super::read_committed_workspace_state(&workspace, false)
        })
        .await
        .ok()
        .and_then(|result| result.ok().flatten())
        .ok_or_else(|| {
            failure(
                "SOURCE_UNAVAILABLE",
                "source.owner",
                "Committed project registry is unavailable",
            )
        });
    }
    let bytes = tokio::fs::read(super::workspace_state_path(metadata_root))
        .await
        .map_err(|_| {
            failure(
                "SOURCE_UNAVAILABLE",
                "source.owner",
                "Canonical project registry is unavailable",
            )
        })?;
    serde_json::from_slice(&bytes).map_err(|_| {
        failure(
            "SOURCE_UNAVAILABLE",
            "source.owner",
            "Canonical project registry is invalid",
        )
    })
}

fn metadata_root_absent(root: &Path) -> bool {
    matches!(root.symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}

pub(crate) fn execution_history_metadata_root(workspace: &Path) -> PathBuf {
    crate::git::find_existing_macro_metadata_worktree_root(workspace)
        .unwrap_or_else(|| workspace.join(".macro"))
}

async fn read_committed_execution_plan(
    repo_path: PathBuf,
    branch: &str,
    plan_id: &str,
    read_manifest: bool,
) -> crate::db::agsdl_execution::Result<Option<(String, Option<String>)>> {
    use crate::db::agsdl_execution::failure;
    use crate::git::metadata_read::{
        local_macro_tree, open_unchecked_out_macro_repo, read_macro_plan_file,
    };
    let path = architect_plan_dir(Path::new(""), branch, plan_id);
    let unavailable = |_| {
        failure(
            "SOURCE_UNAVAILABLE",
            "source",
            "Cannot read committed plan metadata",
        )
    };
    tokio::task::spawn_blocking(move || {
        let Ok(repo_path) = repo_path.canonicalize() else {
            return Ok(None);
        };
        let Some(repo) = open_unchecked_out_macro_repo(&repo_path).map_err(unavailable)? else {
            return Ok(None);
        };
        let Some((_, tree)) = local_macro_tree(&repo).map_err(unavailable)? else {
            return Ok(None);
        };
        let read = |file| read_macro_plan_file(&repo, &tree, &path.join(file)).map_err(unavailable);
        let Some(plan) = read("plan.json")? else {
            return Ok(None);
        };
        let manifest = if read_manifest {
            read("manifest.json")?
        } else {
            None
        };
        Ok(Some((plan, manifest)))
    })
    .await
    .map_err(|_| failure("SOURCE_UNAVAILABLE", "source", "Committed plan read failed"))?
}

fn execution_project<'a>(
    state: &'a super::WorkspaceState,
    project_id: &str,
    allow_archived: bool,
) -> crate::db::agsdl_execution::Result<&'a super::metadata::ProjectDto> {
    use crate::db::agsdl_execution::failure;
    let matches: Vec<_> = state
        .standalone_projects
        .iter()
        .chain(
            state
                .project_groups
                .iter()
                .flat_map(|group| group.projects.iter()),
        )
        .filter(|project| project.id == project_id)
        .collect();
    if matches.len() != 1
        || (!allow_archived
            && (matches[0].archived_at.is_some() || matches[0].status == "archived"))
    {
        return Err(failure(
            "SOURCE_UNAVAILABLE",
            "source.owner.projectId",
            "Project is absent, archived or ambiguous",
        ));
    }
    Ok(matches[0])
}

pub(crate) async fn lock_execution_source_owner(
    workspace_path: &Path,
    metadata_root: &Path,
    owner: &crate::db::agsdl_execution::dto::EngineSourceOwner,
    expected: Option<&crate::db::agsdl_execution::dto::EngineSourceRevision>,
) -> crate::db::agsdl_execution::Result<LockedExecutionSource> {
    match lock_execution_owner(
        workspace_path,
        metadata_root,
        owner,
        expected,
        None,
        false,
        false,
    )
    .await?
    {
        LockedExecutionOwnerResult::Source(source) => Ok(source),
        LockedExecutionOwnerResult::Owner(_) => unreachable!("source lock returned owner only"),
    }
}

/// Authenticate and hold the canonical plan owner for historical reads. This
/// never invents a current AgSDL source or grants permission to execute.
pub(crate) async fn lock_execution_history_owner(
    workspace_path: &Path,
    metadata_root: &Path,
    owner: &crate::db::agsdl_execution::dto::EngineSourceOwner,
) -> crate::db::agsdl_execution::Result<LockedExecutionHistoryOwner> {
    match lock_execution_owner(workspace_path, metadata_root, owner, None, None, true, true).await?
    {
        LockedExecutionOwnerResult::Owner(owner) => Ok(owner),
        LockedExecutionOwnerResult::Source(_) => unreachable!("history lock returned source"),
    }
}

/// Read canonical owner/conversation without requiring executable source or cards.
pub(crate) async fn lock_execution_intent_scope(
    workspace_path: &Path,
    metadata_root: &Path,
    scope: &crate::db::agsdl_execution::intents::ExecutionIntentScope,
    expected: Option<&crate::db::agsdl_execution::dto::EngineSourceRevision>,
) -> crate::db::agsdl_execution::Result<LockedExecutionSource> {
    lock_execution_conversation_scope(workspace_path, metadata_root, scope, expected, false).await
}

pub(crate) async fn lock_execution_correlation_scope(
    workspace_path: &Path,
    scope: &crate::db::agsdl_execution::intents::ExecutionIntentScope,
) -> crate::db::agsdl_execution::Result<LockedExecutionSource> {
    let root = execution_history_metadata_root(workspace_path);
    lock_execution_conversation_scope(workspace_path, &root, scope, None, true).await
}

async fn lock_execution_conversation_scope(
    workspace_path: &Path,
    metadata_root: &Path,
    scope: &crate::db::agsdl_execution::intents::ExecutionIntentScope,
    expected: Option<&crate::db::agsdl_execution::dto::EngineSourceRevision>,
    allow_committed: bool,
) -> crate::db::agsdl_execution::Result<LockedExecutionSource> {
    lock_execution_owner(
        workspace_path,
        metadata_root,
        &scope.owner,
        expected,
        Some(&scope.conversation_id),
        false,
        allow_committed,
    )
    .await
    .and_then(|locked| match locked {
        LockedExecutionOwnerResult::Source(source) => Ok(source),
        LockedExecutionOwnerResult::Owner(_) => unreachable!("intent lock returned owner only"),
    })
    .map_err(|mut error| {
        error.code = match error.code.as_str() {
            "INTENT_SOURCE_CHANGED" => "INTENT_SOURCE_CHANGED",
            "SOURCE_UNAVAILABLE" => "INTENT_SCOPE_UNAVAILABLE",
            "STORAGE" => "STORAGE",
            _ => "INTENT_SCOPE_INVALID",
        }
        .into();
        error
    })
}

async fn lock_execution_owner(
    workspace_path: &Path,
    metadata_root: &Path,
    owner: &crate::db::agsdl_execution::dto::EngineSourceOwner,
    expected: Option<&crate::db::agsdl_execution::dto::EngineSourceRevision>,
    conversation_id: Option<&str>,
    owner_only: bool,
    allow_committed: bool,
) -> crate::db::agsdl_execution::Result<LockedExecutionOwnerResult> {
    use crate::db::agsdl_execution::failure;
    use sha2::{Digest, Sha256};
    #[derive(Deserialize)]
    struct SourceEnvelope {
        source: String,
        #[serde(default)]
        display: serde_json::Value,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SourcePlan {
        id: String,
        project_id: Option<String>,
        #[serde(default)]
        project_ids: Vec<String>,
        revision: Option<i64>,
        archived_at: Option<String>,
        deleted_at: Option<String>,
        #[serde(default)]
        agsdl: Option<Box<serde_json::value::RawValue>>,
        conversation_id: Option<String>,
        updated_at: Option<String>,
        target_branch: Option<String>,
    }
    if expected.is_some_and(|value| &value.owner != owner) {
        return Err(failure(
            "CORRELATION",
            "source.owner",
            "Expected source belongs to another owner",
        ));
    }
    let valid_component = |name: &str| {
        !name.is_empty()
            && !name.contains(['\\', ':', '\0'])
            && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
            && Path::new(name)
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
    };
    if !valid_component(&owner.branch)
        || !valid_component(&owner.plan_id)
        || owner.plan_id.contains('/')
        || owner.plan_id.contains('\\')
    {
        return Err(failure(
            "CORRELATION",
            "source.owner",
            "Invalid metadata identity",
        ));
    }
    // Project identity comes from the native workspace registry, not the
    // caller's hint that resolve_project_scopes may attach to workspace roots.
    let state = read_execution_registry(workspace_path, metadata_root, allow_committed).await?;
    let initial_project =
        execution_project(&state, &owner.project_id, owner_only).map_err(|mut error| {
            if conversation_id.is_some() {
                error.code = "INTENT_SCOPE_INVALID".into();
            }
            error
        })?;
    let requested_projects = HashSet::from([owner.project_id.clone()]);
    let initial_projects = collect_workspace_state_project_paths(&state, Some(&requested_projects));
    if initial_projects.is_empty() {
        return Err(failure(
            "CORRELATION",
            "source.owner.projectId",
            "Project is absent from native metadata",
        ));
    }
    let scopes = resolve_project_scopes_observed(
        workspace_path,
        metadata_root,
        std::slice::from_ref(&owner.project_id),
        &state,
        false,
        allow_committed,
    )
    .await
    .map_err(|_| {
        failure(
            "SOURCE_UNAVAILABLE",
            "source",
            "Cannot resolve metadata project",
        )
    })?;
    let mut scopes = scopes
        .into_iter()
        .map(|mut scope| {
            // The existing editor resolver uses hints to label workspace scopes.
            // A capture treats that scope as a candidate, never as an owner proof.
            if scope.source == "workspace" {
                scope.project_id = None;
            }
            scope
        })
        .filter(|scope| {
            scope.source == "workspace" || scope.project_id.as_deref() == Some(&owner.project_id)
        })
        .collect::<Vec<_>>();
    // Preserve actual registry-derived project roots before merging copies that
    // share a metadata root with the workspace candidate.
    let registered_roots: HashSet<_> = scopes
        .iter()
        .filter(|scope| {
            scope.source == "project" && scope.project_id.as_deref() == Some(&owner.project_id)
        })
        .map(|scope| scope.metadata_root.clone())
        .collect();
    scopes.sort_by(|a, b| a.metadata_root.cmp(&b.metadata_root));
    scopes.dedup_by(|a, b| a.metadata_root == b.metadata_root);
    let mut guards = Vec::new();
    for scope in &scopes {
        guards.push(
            super::lock_plan_lifecycle(&scope.metadata_root, &owner.branch, &owner.plan_id)
                .await
                .map_err(|_| {
                    failure("SOURCE_UNAVAILABLE", "source", "Cannot lock canonical plan")
                })?,
        );
    }
    // Resolve roots before locking. Lifecycle -> sorted canonical content keys ->
    // workspace registry -> SQLite. Direct FS writes acquire only content; native
    // workspace batches acquire those keys in the same sorted order. Do not
    // resolve roots or acquire lifecycle locks again while content locks are held.
    let mut content_keys = Vec::with_capacity(scopes.len());
    let mut registered_plan_keys = HashSet::new();
    for scope in &scopes {
        let path = architect_plan_dir(&scope.metadata_root, &owner.branch, &owner.plan_id)
            .join("plan.json");
        let key = crate::fs::mutation_locks::native_content_mutation_key(&path).await;
        if registered_roots.contains(&scope.metadata_root) {
            registered_plan_keys.insert(key.clone());
        }
        content_keys.push(key);
        if conversation_id.is_some() {
            let manifest = architect_plan_dir(&scope.metadata_root, &owner.branch, &owner.plan_id)
                .join("manifest.json");
            content_keys
                .push(crate::fs::mutation_locks::native_content_mutation_key(&manifest).await);
        }
    }
    content_keys.sort();
    content_keys.dedup();
    let mut content_guards = Vec::with_capacity(content_keys.len());
    for key in &content_keys {
        content_guards.push(
            crate::fs::mutation_locks::content_mutation_lock(key)
                .lock_owned()
                .await,
        );
    }
    let state_guard = super::lock_workspace_state(metadata_root).await;
    let locked_root = metadata_root.to_path_buf();
    let committed_registry = allow_committed && metadata_root_absent(metadata_root);
    let file_guard = if committed_registry {
        None
    } else {
        Some(
            tokio::task::spawn_blocking(move || super::lock_workspace_state_file(&locked_root))
                .await
                .map_err(|_| {
                    failure(
                        "SOURCE_UNAVAILABLE",
                        "source.owner",
                        "Cannot acquire project registry lock",
                    )
                })?
                .map_err(|_| {
                    failure(
                        "SOURCE_UNAVAILABLE",
                        "source.owner",
                        "Cannot lock project registry",
                    )
                })?,
        )
    };
    let current =
        read_execution_registry(workspace_path, metadata_root, committed_registry).await?;
    if committed_registry && !metadata_root_absent(metadata_root) {
        return Err(failure(
            "SOURCE_UNAVAILABLE",
            "source.owner",
            "Project registry appeared during observation",
        ));
    }
    let current_project =
        execution_project(&current, &owner.project_id, owner_only).map_err(|mut error| {
            if conversation_id.is_some() {
                error.code = "INTENT_SCOPE_INVALID".into();
            }
            error
        })?;
    if serde_json::to_value(current_project)? != serde_json::to_value(initial_project)? {
        return Err(failure(
            "CORRELATION",
            "source.owner",
            "Project configuration changed during capture",
        ));
    }
    if collect_workspace_state_project_paths(&current, Some(&requested_projects))
        != initial_projects
    {
        return Err(failure(
            "CORRELATION",
            "source.owner",
            "Project mapping changed during capture",
        ));
    }
    let mut sources = Vec::new();
    let mut owner_matches = 0usize;
    for scope in scopes {
        let path = architect_plan_dir(&scope.metadata_root, &owner.branch, &owner.plan_id)
            .join("plan.json");
        let locked_key = crate::fs::mutation_locks::native_content_mutation_key(&path).await;
        if !content_keys.contains(&locked_key) {
            return Err(failure(
                "CORRELATION",
                "source",
                "Canonical plan path changed during capture",
            ));
        }
        let committed = allow_committed && metadata_root_absent(&scope.metadata_root);
        let (contents, committed_manifest) = if committed {
            let Some(repo_path) = scope.repo_path else {
                continue;
            };
            let Some(snapshot) = read_committed_execution_plan(
                repo_path,
                &owner.branch,
                &owner.plan_id,
                conversation_id.is_some(),
            )
            .await?
            else {
                continue;
            };
            snapshot
        } else {
            match fs::read_to_string(&path).await {
                Ok(contents) => (contents, None),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => {
                    return Err(failure(
                        "SOURCE_UNAVAILABLE",
                        "source",
                        "Cannot read canonical plan",
                    ))
                }
            }
        };
        let plan: SourcePlan = serde_json::from_str(&contents)
            .map_err(|_| failure("CORRELATION", "source", "Invalid canonical source envelope"))?;
        // Match normalize_plan_record: projectId is the primary member, and projectIds
        // can contain other legitimate owners. Legacy plans with neither field
        // need a canonical project namespace proven by the native registry.
        let mut members = plan.project_ids;
        if let Some(primary) = plan.project_id {
            members.push(primary);
        }
        let members = normalize_string_vec(&members);
        let registered_namespace = registered_plan_keys.contains(&locked_key);
        if !members.is_empty() && !members.contains(&owner.project_id) {
            if registered_namespace {
                return Err(failure(
                    "CORRELATION",
                    "source.owner",
                    "Canonical plan belongs to another project",
                ));
            }
            continue; // An unrelated workspace plan is not this project's copy.
        }
        if members.is_empty() && !registered_namespace {
            continue;
        }
        if (!owner_only && plan.archived_at.is_some()) || plan.deleted_at.is_some() {
            return Err(failure(
                if conversation_id.is_some() {
                    "INTENT_SCOPE_INVALID"
                } else {
                    "SOURCE_UNAVAILABLE"
                },
                "source",
                "Canonical plan is archived or deleted",
            ));
        }
        if plan.id != owner.plan_id
            || plan.revision.unwrap_or(1) < 0
            || (committed
                && plan
                    .target_branch
                    .as_deref()
                    .is_some_and(|branch| !stored_plan_branch_matches(branch, &owner.branch)))
        {
            return Err(failure(
                "CORRELATION",
                "source",
                "Canonical plan revision or identity changed",
            ));
        }
        if owner_only {
            owner_matches += 1;
            continue;
        }
        let agsdl_raw = plan
            .agsdl
            .ok_or_else(|| failure("CORRELATION", "source", "Canonical source is absent"))?;
        let agsdl: SourceEnvelope = serde_json::from_str(agsdl_raw.get())
            .map_err(|_| failure("CORRELATION", "source", "Invalid canonical source envelope"))?;
        if let Some(conversation_id) = conversation_id {
            let manifest_path = path
                .parent()
                .expect("canonical plan directory")
                .join("manifest.json");
            let manifest_key =
                crate::fs::mutation_locks::native_content_mutation_key(&manifest_path).await;
            if !content_keys.contains(&manifest_key) {
                return Err(failure(
                    "INTENT_SCOPE_INVALID",
                    "",
                    "Canonical manifest path changed",
                ));
            }
            let manifest_raw = if committed {
                committed_manifest.ok_or_else(|| {
                    failure("INTENT_SCOPE_INVALID", "", "Committed manifest unavailable")
                })?
            } else {
                fs::read_to_string(&manifest_path).await.map_err(|error| {
                    failure(
                        if error.kind() == std::io::ErrorKind::NotFound {
                            "INTENT_SCOPE_INVALID"
                        } else {
                            "SOURCE_UNAVAILABLE"
                        },
                        "",
                        "Canonical manifest unavailable",
                    )
                })?
            };
            let manifest: ArchitectPlanManifestDto = serde_json::from_str(&manifest_raw)
                .map_err(|_| failure("INTENT_SCOPE_INVALID", "", "Invalid canonical manifest"))?;
            if manifest.plan_id != owner.plan_id
                || manifest.target_branch != owner.branch
                || manifest.revision <= 0
                || plan.revision != Some(manifest.revision)
                || plan.updated_at.as_deref() != Some(&manifest.updated_at)
                || manifest
                    .conversation
                    .conversation_id
                    .as_deref()
                    .or(plan.conversation_id.as_deref())
                    != Some(conversation_id)
            {
                return Err(failure(
                    "INTENT_SCOPE_INVALID",
                    "",
                    "Canonical intent scope differs",
                ));
            }
        }
        let revision = crate::db::agsdl_execution::dto::EngineSourceRevision {
            owner: owner.clone(),
            revision: plan.revision.unwrap_or(1).to_string(),
            source_sha256: format!("{:x}", Sha256::digest(agsdl.source.as_bytes())),
        };
        if expected.is_some_and(|expected| expected != &revision) {
            return Err(failure(
                if conversation_id.is_some() {
                    "INTENT_SOURCE_CHANGED"
                } else {
                    "CORRELATION"
                },
                "source",
                "Canonical source changed",
            ));
        }
        let cards = agsdl
            .display
            .get("cards")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        if conversation_id.is_none() && !cards.is_object() {
            return Err(failure(
                "CORRELATION",
                "display.cards",
                "Invalid canonical card annotations",
            ));
        }
        sources.push((
            agsdl.source,
            revision,
            serde_json::to_string(if conversation_id.is_some() && !cards.is_object() {
                &serde_json::Value::Null
            } else {
                &cards
            })
            .map_err(|_| failure("CORRELATION", "display.cards", "Invalid card annotations"))?,
        ));
    }
    if owner_only {
        if owner_matches == 0 {
            return Err(failure(
                "CORRELATION",
                "source.owner",
                "Canonical plan owner is absent",
            ));
        }
        return Ok(LockedExecutionOwnerResult::Owner(
            LockedExecutionHistoryOwner {
                _guards: guards,
                _content_guards: content_guards,
                _state_guard: state_guard,
                _file_guard: file_guard,
            },
        ));
    }
    if sources.is_empty()
        || (conversation_id.is_none() && sources.iter().any(|source| source != &sources[0]))
    {
        return Err(failure(
            "CORRELATION",
            "source",
            "Canonical source is absent or ambiguous",
        ));
    }
    let current_source_consistent = sources.iter().all(|source| source.1 == sources[0].1);
    let (source, revision, display_cards_json) = sources.remove(0);
    Ok(LockedExecutionOwnerResult::Source(LockedExecutionSource {
        source,
        revision,
        display_cards_json,
        current_source_consistent,
        project: current_project.clone(),
        registry: current,
        _guards: guards,
        _content_guards: content_guards,
        _state_guard: state_guard,
        _file_guard: file_guard,
    }))
}

enum LockedExecutionOwnerResult {
    Source(LockedExecutionSource),
    Owner(LockedExecutionHistoryOwner),
}

/// Holds the same lifecycle, content, registry and file locks as Start, but
/// carries no authored source, revision, policy, or execution authority.
pub(crate) struct LockedExecutionHistoryOwner {
    _guards: Vec<super::PlanLifecycleGuard>,
    _content_guards: Vec<tokio::sync::OwnedMutexGuard<()>>,
    _state_guard: tokio::sync::OwnedMutexGuard<()>,
    _file_guard: Option<super::WorkspaceFileLock>,
}

/// Held by CaptureAuthority::CommitGuard through the repository commit.
/// Content guards, also used by fs_write_file, fence the actual editor writes.
/// Lifecycle guards additionally fence plan lifecycle operations.
#[allow(dead_code)]
pub(crate) struct LockedExecutionSource {
    pub source: String,
    pub revision: crate::db::agsdl_execution::dto::EngineSourceRevision,
    pub display_cards_json: String,
    pub current_source_consistent: bool,
    pub project: super::metadata::ProjectDto,
    pub registry: super::metadata::WorkspaceState,
    _guards: Vec<super::PlanLifecycleGuard>,
    _content_guards: Vec<tokio::sync::OwnedMutexGuard<()>>,
    _state_guard: tokio::sync::OwnedMutexGuard<()>,
    _file_guard: Option<super::WorkspaceFileLock>,
}
