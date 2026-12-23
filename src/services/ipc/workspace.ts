/** workspace IPC wrappers and frontend adapters. */

import type {
  Project,
  ProjectGitFlowSettings,
  ProjectGitSetupCommitResult,
  ProjectGroup,
} from "../../types";
import { invoke } from "../tauriRuntimeBridge";
import type {
  DebugResetProjectReportDto,
  ProjectIconResolutionDto,
  ProjectRegistryDiagnosticsDto,
  WorkspaceBootstrapDto,
  WorkspaceMetadataDto,
  WorkspaceMetadataRecoveryHintDto,
  WorkspaceMetadataRecoveryReportDto,
  WorkspaceProjectRegistryReconcileReportDto,
} from "./workspace.types";

export async function workspaceGetBootstrap(): Promise<WorkspaceBootstrapDto> {
  return invoke<WorkspaceBootstrapDto>("workspace_get_bootstrap");
}

export async function workspaceResolveProjectIcons(projectIds: string[]): Promise<ProjectIconResolutionDto[]> {
  return invoke<ProjectIconResolutionDto[]>("workspace_resolve_project_icons", { projectIds });
}

export async function workspaceListProjects(): Promise<ProjectGroup[]> {
  return invoke<ProjectGroup[]>("workspace_list_projects");
}

export async function workspaceGetMetadata(): Promise<WorkspaceMetadataDto> {
  return invoke<WorkspaceMetadataDto>("workspace_get_metadata");
}

export async function workspaceGetActiveRoot(): Promise<string> {
  return invoke<string>("workspace_get_active_root");
}

export async function workspaceQuarantineLegacyStateLock(): Promise<string> {
  return invoke<string>('workspace_quarantine_legacy_state_lock');
}

export async function workspaceCancelProjectOperation(
  requestId: string,
): Promise<boolean> {
  return invoke<boolean>("workspace_cancel_project_operation", { requestId });
}

export async function workspaceCreateProject(params: {
  name: string;
  description: string;
  groupId?: string | null;
  groupName?: string | null;
  path?: string;
  gitFlowSettings?: ProjectGitFlowSettings | null;
  directEdit?: boolean;
  requestId?: string | null;
}): Promise<Project> {
  return invoke<Project>("workspace_create_project", {
    name: params.name,
    description: params.description,
    groupId: params.groupId ?? null,
    groupName: params.groupName ?? null,
    path: params.path ?? null,
    gitFlowSettings: params.gitFlowSettings ?? null,
    ...(params.directEdit !== undefined ? { directEdit: params.directEdit } : {}),
    requestId: params.requestId ?? null,
  });
}

export async function workspaceCreateNewProjectRepo(params: {
  repoName: string;
  parentPath: string;
  folderName: string;
  groupId?: string | null;
  groupName?: string | null;
  gitFlowSettings?: ProjectGitFlowSettings | null;
  requestId?: string | null;
}): Promise<ProjectGitSetupCommitResult> {
  return invoke<ProjectGitSetupCommitResult>("workspace_create_new_project_repo", {
    repoName: params.repoName,
    parentPath: params.parentPath,
    folderName: params.folderName,
    groupId: params.groupId ?? null,
    groupName: params.groupName ?? null,
    gitFlowSettings: params.gitFlowSettings ?? null,
    requestId: params.requestId ?? null,
  });
}

export async function workspaceImportGitRepo(params: {
  gitUrl: string;
  projectName: string;
  branch: string;
  groupId?: string | null;
  groupName?: string | null;
  path?: string;
  gitFlowSettings?: ProjectGitFlowSettings | null;
}): Promise<Project> {
  return invoke<Project>("workspace_import_git_repo", {
    gitUrl: params.gitUrl,
    projectName: params.projectName,
    branch: params.branch,
    groupId: params.groupId ?? null,
    groupName: params.groupName ?? null,
    path: params.path ?? null,
    gitFlowSettings: params.gitFlowSettings ?? null,
  });
}

export async function workspaceRenameProjectGroup(params: {
  groupId: string;
  name: string;
}): Promise<ProjectGroup> {
  return invoke<ProjectGroup>("workspace_rename_project_group", {
    groupId: params.groupId,
    name: params.name,
  });
}

export async function workspaceCreateProjectGroup(params: {
  name: string;
  projectIds: string[];
}): Promise<ProjectGroup[]> {
  return invoke<ProjectGroup[]>("workspace_create_project_group", {
    name: params.name,
    projectIds: params.projectIds,
  });
}

export async function workspaceMoveProjectToGroup(params: {
  projectId: string;
  groupId?: string | null;
}): Promise<ProjectGroup[]> {
  return invoke<ProjectGroup[]>("workspace_move_project_to_group", {
    projectId: params.projectId,
    groupId: params.groupId ?? null,
  });
}

export async function workspaceRenameProject(params: {
  projectId: string;
  name: string;
}): Promise<Project> {
  return invoke<Project>("workspace_rename_project", {
    projectId: params.projectId,
    name: params.name,
  });
}

export async function workspaceArchiveProjectGroup(params: {
  groupId: string;
}): Promise<ProjectGroup> {
  return invoke<ProjectGroup>("workspace_archive_project_group", {
    groupId: params.groupId,
  });
}

export async function workspaceArchiveProject(params: {
  projectId: string;
}): Promise<Project> {
  return invoke<Project>("workspace_archive_project", {
    projectId: params.projectId,
  });
}

export async function workspaceRestoreProjectGroup(params: {
  groupId: string;
}): Promise<ProjectGroup> {
  return invoke<ProjectGroup>("workspace_restore_project_group", {
    groupId: params.groupId,
  });
}

export async function workspaceRestoreProject(params: {
  projectId: string;
}): Promise<Project> {
  return invoke<Project>("workspace_restore_project", {
    projectId: params.projectId,
  });
}

export async function workspaceRemoveProjectGroup(params: {
  groupId: string;
}): Promise<ProjectGroup[]> {
  return invoke<ProjectGroup[]>("workspace_remove_project_group", {
    groupId: params.groupId,
  });
}

export async function workspaceRemoveProject(params: {
  projectId: string;
}): Promise<ProjectGroup[]> {
  return invoke<ProjectGroup[]>("workspace_remove_project", {
    projectId: params.projectId,
  });
}

export async function workspaceDebugResetProject(params: {
  projectId: string;
  force: boolean;
}): Promise<DebugResetProjectReportDto> {
  return invoke<DebugResetProjectReportDto>("workspace_debug_reset_project", {
    projectId: params.projectId,
    force: params.force,
  });
}

export async function workspaceCloseProject(params: {
  projectId: string;
}): Promise<ProjectGroup[]> {
  return invoke<ProjectGroup[]>("workspace_close_project", {
    projectId: params.projectId,
  });
}

export async function workspaceGetProjectRegistryDiagnostics(): Promise<ProjectRegistryDiagnosticsDto> {
  return invoke<ProjectRegistryDiagnosticsDto>(
    "workspace_get_project_registry_diagnostics",
  );
}

export async function workspaceRecoverMissingMetadata(params: {
  attemptPull: boolean;
  projects: WorkspaceMetadataRecoveryHintDto[];
}): Promise<WorkspaceMetadataRecoveryReportDto> {
  return invoke<WorkspaceMetadataRecoveryReportDto>(
    "workspace_recover_missing_metadata",
    {
      request: {
        attemptPull: params.attemptPull,
        projects: params.projects,
      },
    },
  );
}

export async function workspaceDiscoverRecoverableProjects(params: {
  maxChildrenPerRoot?: number;
} = {}): Promise<WorkspaceProjectRegistryReconcileReportDto> {
  return invoke<WorkspaceProjectRegistryReconcileReportDto>(
    "workspace_discover_recoverable_projects",
    {
      request: {
        maxChildrenPerRoot: params.maxChildrenPerRoot ?? null,
      },
    },
  );
}

export async function workspaceReconcileProjectRegistryFromHints(params: {
  projects: WorkspaceMetadataRecoveryHintDto[];
}): Promise<WorkspaceProjectRegistryReconcileReportDto> {
  return invoke<WorkspaceProjectRegistryReconcileReportDto>(
    "workspace_reconcile_project_registry_from_hints",
    {
      request: {
        projects: params.projects,
      },
    },
  );
}
