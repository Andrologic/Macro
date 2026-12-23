import type { OmitFields } from './compatibility.types';
import { invoke } from "../tauriRuntimeBridge";
import type {
  GitConflictFileDto,
  GitFilePairDto,
  GitLogPageDto,
  GitRemoteDto,
  GitStartMergeResolutionDto,
  GitStatusDto,
  GitSyncDto,
  GitTaskStartPointsDto,
  GitWorkflowSessionIdentity,
} from "./git.types";

const normalizeGitStatus = (
  status: OmitFields<GitStatusDto, "conflictedFiles" | "mergeInProgress">,
): GitStatusDto => {
  const conflictedFiles = status.conflicted_files ?? [];
  const mergeInProgress = status.merge_in_progress ?? false;

  return {
    ...status,
    conflicted_files: conflictedFiles,
    merge_in_progress: mergeInProgress,
    conflictedFiles,
    mergeInProgress,
  };
};

export async function gitStatus(repoPath: string): Promise<GitStatusDto> {
  const status = await invoke<
    OmitFields<GitStatusDto, "conflictedFiles" | "mergeInProgress">
  >("git_status", { repoPath });
  return normalizeGitStatus(status);
}

export async function gitLogPage(params: {
  repoPath: string;
  limit?: number;
  offset?: number;
  branch?: string;
}): Promise<GitLogPageDto> {
  return invoke<GitLogPageDto>("git_log_page", {
    repoPath: params.repoPath,
    limit: params.limit ?? null,
    offset: params.offset ?? null,
    branch: params.branch ?? null,
  });
}

export async function gitStartMergeResolution(params: {
  repoPath: string;
  branchName: string;
  intoBranch: string;
}): Promise<GitStartMergeResolutionDto> {
  return invoke<GitStartMergeResolutionDto>("git_start_merge_resolution", {
    repoPath: params.repoPath,
    branchName: params.branchName,
    intoBranch: params.intoBranch,
  });
}

export async function gitFastForward(params: {
  repoPath: string;
  sourceBranch: string;
  targetBranch: string;
}): Promise<string> {
  return invoke<string>("git_fast_forward", {
    repoPath: params.repoPath,
    sourceBranch: params.sourceBranch,
    targetBranch: params.targetBranch,
  });
}

export async function gitRebaseBranch(params: {
  repoPath: string;
  branchName: string;
  ontoBranch: string;
  confirm: boolean;
}): Promise<string> {
  return invoke<string>("git_rebase_branch", {
    repoPath: params.repoPath,
    branchName: params.branchName,
    ontoBranch: params.ontoBranch,
    confirm: params.confirm,
  });
}

export async function gitAdd(params: {
  repoPath: string;
  paths: string[];
}): Promise<void> {
  return invoke("git_add", { repoPath: params.repoPath, paths: params.paths });
}

export async function gitReset(params: {
  repoPath: string;
  mode: "soft" | "mixed" | "hard";
  commit?: string;
  confirm?: boolean;
}): Promise<void> {
  return invoke("git_reset", {
    repoPath: params.repoPath,
    mode: params.mode,
    commit: params.commit ?? null,
    confirm: params.confirm ?? null,
  });
}

export async function gitAbortMerge(params: {
  repoPath: string;
  confirm: boolean;
}): Promise<void> {
  return invoke("git_abort_merge", {
    repoPath: params.repoPath,
    confirm: params.confirm,
  });
}

export async function gitReadFilePair(params: {
  repoPath: string;
  path: string;
}): Promise<GitFilePairDto> {
  return invoke<GitFilePairDto>("git_read_file_pair", {
    repoPath: params.repoPath,
    path: params.path,
  });
}

export async function gitCancelReview(requestId: string): Promise<void> {
  return invoke<void>('git_cancel_review', { requestId });
}

export async function directStagePaths(params: {
  taskId: string;
  projectPath: string;
  checkpointId?: string;
  snapshotId: string;
  paths: string[];
}): Promise<void> {
  return invoke<void>('direct_stage_paths', params);
}

export async function directUnstagePaths(params: {
  taskId: string;
  projectPath: string;
  checkpointId?: string;
  paths: string[];
}): Promise<void> {
  return invoke<void>('direct_unstage_paths', params);
}

export async function directRestoreWorktreePaths(params: {
  taskId: string;
  projectPath: string;
  checkpointId?: string;
  snapshotId: string;
  paths: string[];
  requestId: string;
}): Promise<void> {
  return invoke<void>('direct_restore_worktree_paths', params);
}

export async function directAcceptChanges(params: {
  taskId: string;
  projectPath: string;
  checkpointId?: string;
}): Promise<string> {
  return invoke<string>('direct_accept_changes', params);
}

export async function gitReadConflictFile(params: {
  repoPath: string;
  workflowSession?: GitWorkflowSessionIdentity;
  path: string;
}): Promise<GitConflictFileDto> {
  return invoke<GitConflictFileDto>("git_read_conflict_file", {
    repoPath: params.repoPath,
    ...(params.workflowSession ? { workflowSession: params.workflowSession } : {}),
    path: params.path,
  });
}

export async function gitWriteConflictResolution(params: {
  repoPath: string;
  workflowSession?: GitWorkflowSessionIdentity;
  path: string;
  content: string;
  stage?: boolean;
}): Promise<void> {
  return invoke("git_write_conflict_resolution", {
    repoPath: params.repoPath,
    ...(params.workflowSession ? { workflowSession: params.workflowSession } : {}),
    path: params.path,
    content: params.content,
    stage: params.stage ?? true,
  });
}

export async function gitAcceptConflictSide(params: {
  repoPath: string;
  workflowSession?: GitWorkflowSessionIdentity;
  path: string;
  side: "ours" | "theirs";
}): Promise<void> {
  return invoke("git_accept_conflict_side", {
    repoPath: params.repoPath,
    ...(params.workflowSession ? { workflowSession: params.workflowSession } : {}),
    path: params.path,
    side: params.side,
  });
}

export async function gitCompleteMerge(params: {
  repoPath: string;
}): Promise<string> {
  return invoke<string>("git_complete_merge", {
    repoPath: params.repoPath,
  });
}

export async function gitTaskStartPoints(params: {
  repoPath: string;
}): Promise<GitTaskStartPointsDto> {
  return invoke<GitTaskStartPointsDto>("git_task_start_points", {
    repoPath: params.repoPath,
  });
}

export async function gitPush(params: {
  repoPath: string;
  remote?: string;
  branch?: string;
}): Promise<GitSyncDto> {
  return invoke<GitSyncDto>("git_push", {
    repoPath: params.repoPath,
    remote: params.remote ?? null,
    branch: params.branch ?? null,
  });
}

export async function gitRemoteAddOrigin(params: {
  repoPath: string;
  url: string;
}): Promise<GitRemoteDto> {
  return invoke<GitRemoteDto>("git_remote_add_origin", {
    repoPath: params.repoPath,
    url: params.url,
  });
}

export async function gitFetch(params: {
  repoPath: string;
  remote?: string;
  branch?: string;
}): Promise<GitSyncDto> {
  return invoke<GitSyncDto>("git_fetch", {
    repoPath: params.repoPath,
    remote: params.remote ?? null,
    branch: params.branch ?? null,
  });
}
