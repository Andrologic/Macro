use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceState {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default, rename = "workspaceRevision")]
    pub workspace_revision: u64,
    #[serde(default, rename = "standaloneProjects")]
    pub standalone_projects: Vec<ProjectDto>,
    #[serde(default, rename = "projectRegistryExplicitlyEmpty")]
    pub project_registry_explicitly_empty: bool,
    #[serde(default)]
    pub project_groups: Vec<ProjectGroupDto>,
    #[serde(default)]
    pub current_plan: Option<PlanDto>,
    #[serde(default)]
    pub plan_nodes: Vec<PlanNodeDto>,
    #[serde(default)]
    pub predicted_branches: Vec<PredictedBranchDto>,
    #[serde(default)]
    pub manual_features: Vec<ManualFeatureDto>,
    #[serde(default, rename = "deletedManualFeatureIds")]
    pub deleted_manual_feature_ids: Vec<String>,
    #[serde(default, rename = "reservedStandaloneFeatureSlugs")]
    pub reserved_standalone_feature_slugs: Vec<String>,
}

impl Default for WorkspaceState {
    fn default() -> Self {
        Self {
            version: default_version(),
            workspace_revision: 0,
            standalone_projects: Vec::new(),
            project_registry_explicitly_empty: false,
            project_groups: Vec::new(),
            current_plan: None,
            plan_nodes: Vec::new(),
            predicted_branches: Vec::new(),
            manual_features: Vec::new(),
            deleted_manual_feature_ids: Vec::new(),
            reserved_standalone_feature_slugs: Vec::new(),
        }
    }
}

const fn default_version() -> u32 {
    4
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceBootstrapDto {
    #[serde(rename = "standaloneProjects")]
    pub standalone_projects: Vec<ProjectDto>,
    #[serde(rename = "projectGroups")]
    pub project_groups: Vec<ProjectGroupDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceMetadataDto {
    pub workspace_path: String,
    pub metadata_path: String,
    pub project_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceMetadataRecoveryHintDto {
    #[serde(default, rename = "projectId")]
    pub project_id: String,
    #[serde(default, rename = "groupId")]
    pub group_id: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub path: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceRecoverMissingMetadataRequestDto {
    #[serde(default, rename = "attemptPull")]
    pub attempt_pull: bool,
    #[serde(default)]
    pub projects: Vec<WorkspaceMetadataRecoveryHintDto>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceReconcileProjectRegistryFromHintsRequestDto {
    #[serde(default)]
    pub projects: Vec<WorkspaceMetadataRecoveryHintDto>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceReconcileProjectRegistryFromKnownParentsRequestDto {
    #[serde(default, rename = "maxChildrenPerRoot")]
    pub max_children_per_root: Option<usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(ts_rs::TS)]
pub struct WorkspaceProjectRegistryReconcileSkippedDto {
    pub project_id: Option<String>,
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(ts_rs::TS)]
pub struct WorkspaceProjectRegistryReconcileReportDto {
    pub status: String,
    #[serde(default)]
    pub discovered_projects: Vec<ProjectDto>,
    pub added_projects: Vec<ProjectDto>,
    pub skipped_projects: Vec<WorkspaceProjectRegistryReconcileSkippedDto>,
    pub duplicate_paths: Vec<String>,
    pub invalid_paths: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceMetadataRecoveryReportDto {
    pub status: String,
    #[serde(default, rename = "restoredCommit")]
    pub restored_commit: Option<String>,
    #[serde(default, rename = "pullAttempted")]
    pub pull_attempted: bool,
    #[serde(default, rename = "pullSucceeded")]
    pub pull_succeeded: bool,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct DebugResetProjectReportDto {
    #[serde(rename = "projectId")]
    pub project_id: String,
    #[serde(rename = "projectName")]
    pub project_name: String,
    #[serde(rename = "removedRegistryEntry")]
    pub removed_registry_entry: bool,
    #[serde(rename = "removedTaskWorktrees")]
    pub removed_task_worktrees: usize,
    #[serde(rename = "removedMetadataWorktree")]
    pub removed_metadata_worktree: bool,
    #[serde(rename = "removedMacroBranch")]
    pub removed_macro_branch: bool,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct WorkspaceTaskExecutionTargetDto {
    #[serde(rename = "projectId")]
    pub project_id: String,
    #[serde(rename = "branchName")]
    pub branch_name: String,
    #[serde(default, rename = "targetBranchName")]
    pub target_branch_name: Option<String>,
    #[serde(default, rename = "executionMode")]
    pub execution_mode: Option<String>,
    #[serde(default, rename = "executionKind")]
    pub execution_kind: Option<String>,
    #[serde(default, rename = "checkpointId")]
    pub checkpoint_id: Option<String>,
    #[serde(default, rename = "baseCommitHash")]
    pub base_commit_hash: Option<String>,
    #[serde(rename = "worktreeKey")]
    pub worktree_key: String,
    #[serde(default, rename = "repoPath")]
    pub repo_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ManualFeatureMergeWorkflowDirtyFileDto {
    pub path: String,
    pub status: String,
    pub area: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(ts_rs::TS)]
pub struct ManualFeatureMergeWorkflowGitSessionDto {
    pub session_id: String,
    pub task_id: String,
    pub source_branch: String,
    pub target_branch: String,
    pub source_commit: String,
    pub target_commit: String,
    pub integrated_commit: Option<String>,
    pub status: String,
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ManualFeatureMergeWorkflowRepositoryDto {
    #[serde(
        default,
        rename = "workflowSession",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub workflow_session: Option<ManualFeatureMergeWorkflowGitSessionDto>,
    #[serde(
        default,
        rename = "repositoryRootPath",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub repository_root_path: Option<String>,
    #[serde(default, rename = "integrationWorktreePath")]
    pub integration_worktree_path: Option<String>,
    #[serde(default, rename = "mergeInProgress")]
    pub merge_in_progress: bool,
    pub id: String,
    #[serde(rename = "projectId")]
    pub project_id: String,
    #[serde(rename = "repoPath")]
    pub repo_path: String,
    #[serde(rename = "sourceBranchName")]
    pub source_branch_name: String,
    #[serde(rename = "targetBranchName")]
    pub target_branch_name: String,
    pub state: String,
    #[serde(default, rename = "hadChangesAtStart")]
    pub had_changes_at_start: bool,
    #[serde(default, rename = "mergeAppliedAt")]
    pub merge_applied_at: Option<String>,
    #[serde(default, rename = "blockingKind")]
    pub blocking_kind: Option<String>,
    #[serde(default, rename = "blockingReason")]
    pub blocking_reason: Option<String>,
    #[serde(default, rename = "conflictFiles")]
    pub conflict_files: Vec<String>,
    #[serde(default, rename = "dirtyFiles")]
    pub dirty_files: Vec<ManualFeatureMergeWorkflowDirtyFileDto>,
    #[serde(default)]
    pub ahead: u32,
    #[serde(default)]
    pub behind: u32,
    #[serde(default, rename = "isSourcePublished")]
    pub is_source_published: bool,
    #[serde(default, rename = "mergeStrategy")]
    pub merge_strategy: Option<String>,
    #[serde(default, rename = "recommendedAction")]
    pub recommended_action: Option<String>,
    #[serde(default, rename = "availableActions")]
    pub available_actions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ManualFeatureMergeWorkflowDto {
    pub kind: String,
    pub phase: String,
    #[serde(rename = "taskStatus")]
    pub task_status: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(default, rename = "lastLoadedAt")]
    pub last_loaded_at: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub repositories: Vec<ManualFeatureMergeWorkflowRepositoryDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ManualFeatureDto {
    pub id: String,
    #[serde(rename = "conversationId")]
    pub conversation_id: String,
    #[serde(default)]
    pub draft: bool,
    pub title: String,
    pub description: String,
    pub status: String,
    #[serde(default, rename = "featureSlug")]
    pub feature_slug: Option<String>,
    #[serde(default, rename = "taskKind")]
    pub task_kind: Option<String>,
    #[serde(default, rename = "branchName")]
    pub branch_name: Option<String>,
    #[serde(default, rename = "archivedAt")]
    pub archived_at: Option<String>,
    #[serde(default, rename = "archiveReason")]
    pub archive_reason: Option<String>,
    #[serde(default, rename = "mergedAt")]
    pub merged_at: Option<String>,
    #[serde(default = "default_manual_feature_base_branch", rename = "baseBranch")]
    pub base_branch: String,
    #[serde(default, rename = "projectIds")]
    pub project_ids: Vec<String>,
    #[serde(default, rename = "contextProjectIds")]
    pub context_project_ids: Vec<String>,
    #[serde(default, rename = "executionTargets")]
    pub execution_targets: Vec<WorkspaceTaskExecutionTargetDto>,
    #[serde(default, rename = "mergeWorkflow")]
    pub merge_workflow: Option<ManualFeatureMergeWorkflowDto>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

fn default_manual_feature_base_branch() -> String {
    "main".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectGroupDto {
    pub id: String,
    pub name: String,
    #[serde(rename = "isOpen")]
    pub is_open: bool,
    pub projects: Vec<ProjectDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectGitFlowSettingsDto {
    #[serde(default = "default_project_git_base_branch", rename = "baseBranch")]
    pub base_branch: String,
    #[serde(default = "default_project_git_main_branch", rename = "mainBranch")]
    pub main_branch: String,
    #[serde(
        default = "default_project_git_completion_merge_policy",
        rename = "completionMergePolicy"
    )]
    pub completion_merge_policy: String,
    #[serde(
        default = "default_project_git_plan_branch_template",
        rename = "planBranchTemplate"
    )]
    pub plan_branch_template: String,
    #[serde(
        default = "default_project_git_feature_branch_template",
        rename = "featureBranchTemplate"
    )]
    pub feature_branch_template: String,
    #[serde(
        default = "default_project_git_standalone_feature_branch_template",
        rename = "standaloneFeatureBranchTemplate"
    )]
    pub standalone_feature_branch_template: String,
    #[serde(
        default = "default_project_git_release_branch_template",
        rename = "releaseBranchTemplate"
    )]
    pub release_branch_template: String,
    #[serde(
        default = "default_project_git_hotfix_branch_template",
        rename = "hotfixBranchTemplate"
    )]
    pub hotfix_branch_template: String,
    #[serde(
        default = "default_project_git_bugfix_branch_template",
        rename = "bugfixBranchTemplate"
    )]
    pub bugfix_branch_template: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectGitFlowDetectionDto {
    #[serde(rename = "repoDetected")]
    pub repo_detected: bool,
    pub branches: Vec<String>,
    #[serde(default, rename = "currentBranch")]
    pub current_branch: Option<String>,
    #[serde(default, rename = "suggestedMainBranch")]
    pub suggested_main_branch: Option<String>,
    #[serde(default, rename = "suggestedBaseBranch")]
    pub suggested_base_branch: Option<String>,
    #[serde(default, rename = "suggestedCommitBranch")]
    pub suggested_commit_branch: Option<String>,
    #[serde(rename = "requiresConfirmation")]
    pub requires_confirmation: bool,
    #[serde(
        default = "default_project_git_detection_setup_state",
        rename = "setupState"
    )]
    pub setup_state: String,
    #[serde(default, rename = "hasInitialCommit")]
    pub has_initial_commit: bool,
    #[serde(default, rename = "resolvedRepoRootPath")]
    pub resolved_repo_root_path: Option<String>,
    #[serde(
        default = "default_project_git_detection_repo_resolution",
        rename = "repoResolution"
    )]
    pub repo_resolution: String,
    #[serde(default, rename = "initialCommitPreviewPaths")]
    pub initial_commit_preview_paths: Vec<String>,
    #[serde(default, rename = "initialCommitPreviewCount")]
    pub initial_commit_preview_count: usize,
    #[serde(default, rename = "initialCommitRiskFlags")]
    pub initial_commit_risk_flags: Vec<String>,
    #[serde(default, rename = "recommendedActionSequence")]
    pub recommended_action_sequence: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectGitSetupCommitResultDto {
    pub project: ProjectDto,
    pub detection: ProjectGitFlowDetectionDto,
}

impl Default for ProjectGitFlowSettingsDto {
    fn default() -> Self {
        Self {
            base_branch: default_project_git_base_branch(),
            main_branch: default_project_git_main_branch(),
            completion_merge_policy: default_project_git_completion_merge_policy(),
            plan_branch_template: default_project_git_plan_branch_template(),
            feature_branch_template: default_project_git_feature_branch_template(),
            standalone_feature_branch_template:
                default_project_git_standalone_feature_branch_template(),
            release_branch_template: default_project_git_release_branch_template(),
            hotfix_branch_template: default_project_git_hotfix_branch_template(),
            bugfix_branch_template: default_project_git_bugfix_branch_template(),
        }
    }
}

fn default_project_git_base_branch() -> String {
    "main".to_string()
}

fn default_project_git_detection_repo_resolution() -> String {
    "none".to_string()
}

fn default_project_git_main_branch() -> String {
    "main".to_string()
}

fn default_project_git_completion_merge_policy() -> String {
    "merge_commit".to_string()
}

fn default_project_git_plan_branch_template() -> String {
    "plan/{planSlug}".to_string()
}

fn default_project_git_feature_branch_template() -> String {
    "feature/{planSlug}/{featureSlug}".to_string()
}

fn default_project_git_standalone_feature_branch_template() -> String {
    "feature/{featureSlug}".to_string()
}

fn default_project_git_release_branch_template() -> String {
    "release/{releaseSlug}".to_string()
}

fn default_project_git_hotfix_branch_template() -> String {
    "hotfix/{hotfixSlug}".to_string()
}

fn default_project_git_bugfix_branch_template() -> String {
    "bugfix/{bugfixSlug}".to_string()
}

fn default_project_path_kind() -> String {
    "windows".to_string()
}

fn is_default_project_path_kind(value: &String) -> bool {
    value == "windows"
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectDto {
    pub id: String,
    pub name: String,
    #[serde(default, rename = "mountName")]
    pub mount_name: String,
    pub path: String,
    pub created_at: String,
    pub status: String,
    #[serde(
        default,
        rename = "archivedAt",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub archived_at: Option<String>,
    #[serde(
        default,
        rename = "archivedFromStatus",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub archived_from_status: Option<String>,
    #[serde(
        default,
        rename = "groupArchivePreviousStatus",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub group_archive_previous_status: Option<String>,
    #[serde(
        default,
        rename = "groupArchivePreviousArchivedAt",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub group_archive_previous_archived_at: Option<String>,
    #[serde(
        default,
        rename = "groupArchivePreviousArchivedFromStatus",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub group_archive_previous_archived_from_status: Option<String>,
    #[serde(default, rename = "gitFlowSettings")]
    pub git_flow_settings: ProjectGitFlowSettingsDto,
    #[serde(default, rename = "userReadOnly")]
    pub user_read_only: bool,
    #[serde(default, rename = "directEdit")]
    pub direct_edit: bool,
    #[serde(default = "default_project_git_setup_state", rename = "gitSetupState")]
    pub git_setup_state: String,
    #[serde(default, rename = "isReadOnly")]
    pub is_read_only: bool,
    #[serde(default, rename = "readOnlyReason")]
    pub read_only_reason: Option<String>,
    #[serde(
        default = "default_project_path_kind",
        rename = "pathKind",
        skip_serializing_if = "is_default_project_path_kind"
    )]
    pub path_kind: String,
    #[serde(default, rename = "wslDistro", skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub wsl_distro: Option<String>,
    #[serde(
        default,
        rename = "wslLinuxPath",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub wsl_linux_path: Option<String>,
    pub metadata: ProjectMetadataDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectMetadataDto {
    pub description: String,
    pub tags: Vec<String>,
    pub team_members: Vec<String>,
    pub api_contracts: Vec<Value>,
    pub dependencies: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct PlanDto {
    pub id: String,
    pub description: String,
    pub created_at: String,
    pub updated_at: String,
    pub status: String,
    pub project_ids: Vec<String>,
    #[serde(default, rename = "contextProjectIds")]
    pub context_project_ids: Vec<String>,
    #[serde(default)]
    pub tasks: Vec<Value>,
    #[serde(default)]
    pub predicted_git_trees: HashMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct PlanNodeDto {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(rename = "type")]
    pub node_type: String,
    pub status: String,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default, rename = "assignedBranch")]
    pub assigned_branch: Option<String>,
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default, rename = "estimatedTime")]
    pub estimated_time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct PredictedBranchDto {
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(default, rename = "parentBranch")]
    pub parent_branch: Option<String>,
    #[serde(rename = "projectId")]
    pub project_id: String,
    #[serde(default, rename = "taskIds")]
    pub task_ids: Vec<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct CreateProjectRequest {
    pub name: String,
    pub description: String,
    pub group_id: Option<String>,
    pub group_name: Option<String>,
    pub path: Option<String>,
    pub git_flow_settings: Option<ProjectGitFlowSettingsDto>,
    #[serde(default)]
    pub direct_edit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct CreateNewProjectRepoRequest {
    pub repo_name: String,
    pub parent_path: String,
    pub folder_name: String,
    pub group_id: Option<String>,
    pub group_name: Option<String>,
    pub git_flow_settings: Option<ProjectGitFlowSettingsDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ImportGitRepoRequest {
    pub git_url: String,
    pub project_name: String,
    pub branch: String,
    pub group_id: Option<String>,
    pub group_name: Option<String>,
    pub path: Option<String>,
    pub git_flow_settings: Option<ProjectGitFlowSettingsDto>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectRegistryRepairReportDto {
    pub duplicate_paths_removed: usize,
    pub empty_groups_removed: usize,
    #[serde(default)]
    pub singleton_groups_migrated: usize,
    pub removed_synthetic_groups: usize,
    pub removed_synthetic_projects: usize,
    pub mount_names_assigned: usize,
    pub removed_group_ids: Vec<String>,
    pub removed_project_ids: Vec<String>,
    pub git_flow_settings_auto_updated: usize,
    #[serde(default)]
    pub project_access_states_updated: usize,
}

impl ProjectRegistryRepairReportDto {
    pub fn has_repairs(&self) -> bool {
        self.duplicate_paths_removed > 0
            || self.empty_groups_removed > 0
            || self.singleton_groups_migrated > 0
            || self.removed_synthetic_groups > 0
            || self.removed_synthetic_projects > 0
            || self.mount_names_assigned > 0
            || !self.removed_group_ids.is_empty()
            || !self.removed_project_ids.is_empty()
            || self.git_flow_settings_auto_updated > 0
            || self.project_access_states_updated > 0
    }

    pub fn has_destructive_repairs(&self) -> bool {
        self.duplicate_paths_removed > 0
            || self.empty_groups_removed > 0
            || self.removed_synthetic_groups > 0
            || self.removed_synthetic_projects > 0
            || !self.removed_group_ids.is_empty()
            || !self.removed_project_ids.is_empty()
    }
}

fn default_project_git_setup_state() -> String {
    "unknown".to_string()
}

fn default_project_git_detection_setup_state() -> String {
    "not_git".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectRegistryDiagnosticsDto {
    #[serde(default, rename = "rawStandaloneProjects")]
    pub raw_standalone_projects: Vec<ProjectDto>,
    #[serde(rename = "rawProjectGroups")]
    pub raw_project_groups: Vec<ProjectGroupDto>,
    #[serde(default, rename = "sanitizedStandaloneProjects")]
    pub sanitized_standalone_projects: Vec<ProjectDto>,
    #[serde(rename = "sanitizedProjectGroups")]
    pub sanitized_project_groups: Vec<ProjectGroupDto>,
    #[serde(rename = "rawGroupCount")]
    pub raw_group_count: usize,
    #[serde(rename = "rawProjectCount")]
    pub raw_project_count: usize,
    #[serde(rename = "sanitizedGroupCount")]
    pub sanitized_group_count: usize,
    #[serde(rename = "sanitizedProjectCount")]
    pub sanitized_project_count: usize,
    #[serde(rename = "repairReport")]
    pub repair_report: ProjectRegistryRepairReportDto,
}

#[cfg(test)]
mod merge_workflow_tests {
    use super::ManualFeatureMergeWorkflowRepositoryDto;

    #[test]
    fn merge_workflow_repository_preserves_native_receipt_and_workspace_identity() {
        let value = serde_json::json!({
            "id": "web::/repo/integration", "projectId": "web", "repoPath": "/repo/integration",
            "repositoryRootPath": "/repo", "integrationWorktreePath": "/repo/integration",
            "sourceBranchName": "feature/task", "targetBranchName": "develop",
            "state": "blocked", "mergeInProgress": true,
            "workflowSession": {
                "sessionId": "session-1", "taskId": "task-1",
                "sourceBranch": "feature/task", "targetBranch": "develop",
                "sourceCommit": "abc", "targetCommit": "def", "integratedCommit": null,
                "status": "conflicted", "output": "Merge pending"
            }
        });
        let repository: ManualFeatureMergeWorkflowRepositoryDto =
            serde_json::from_value(value.clone()).expect("deserialize merge repository");
        let persisted = serde_json::to_value(repository).expect("serialize merge repository");
        for field in [
            "workflowSession",
            "repositoryRootPath",
            "integrationWorktreePath",
            "mergeInProgress",
        ] {
            assert_eq!(persisted[field], value[field], "lost {field}");
        }
    }
}
