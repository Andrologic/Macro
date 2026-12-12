import { isOperateWorkspace } from '../services/operateWorkspace';
import { useOperateTabsStore } from './useOperateTabsStore';
import { configurationGetLoadedSnapshot } from '../services/configurationClient';
import { type LifecycleContext, createLifecycleScope } from '../services/lifecycleScope';
import { createTaskReviewWorkflow } from '../services/taskReviewWorkflow';
import { createTaskMergeWorkflow } from '../services/taskMergeWorkflow';
import { evolveMergeWorkflowRuntimeRepository, markMergeWorkflowRepositoryMerged } from '../services/taskRepositoryWorkflow';
import type { TaskMergeWorkflowPorts, CompleteTaskOptions } from '../services/taskPortsWorkflow';
export type { TaskCompletionRepositoryRecord } from '../services/taskPortsWorkflow';
import { loadPlanReview } from '../services/architectGitFlowService';
import { create } from 'zustand';
import { createTaskStartupWorkflow } from '../services/taskStartupWorkflow';
import { isWorkflowAgentTask, retainWorkflowTaskOrder, staleWorkflowTask } from '../services/workflowAgentTasks';
import { assertLegacyTaskOwnership } from '../services/workflowTaskOwnership';
import { startWorkflowTaskMonitor } from '../services/workflowTaskMonitor';
import { withTaskLifecycleLock } from '../services/taskLifecycleLease';
import { prepareTaskWorkspaces } from '../services/taskWorkspacePreparation';
import { deriveTaskPlanStatusUpdate, projectTaskBranchStatus } from '../services/taskPlanStatusWorkflow';
import type { CompletionMergePolicy, StandaloneTaskKind, TaskExecutionTarget, TaskStatus } from '../types';
import i18n from '../i18n';
import {
  createRemoteUnsupportedInRemoteModeError,
  getServiceRuntimeCapabilities,
  REMOTE_UNSUPPORTED_IN_REMOTE_MODE_MESSAGE,
  services,
} from '../services';
import { isPlanMetadataMissingError, toServiceError } from '../services/contracts/errors';
import { isAppShutdownGateActive } from '../services/appShutdownGate';
import { useAppStore } from './useAppStore';
import { useChatStore } from './useChatStore';
import { isConversationRuntimeActive } from './chat/chatRuntimeState';
import { loadPlanLifecycleSagas } from '../services/planLifecycleSaga';
import { getTaskBusinessId, resolveTaskReference, taskReferenceMatches, toPlanLocatorKey } from '../services/durableIdentity';
import { useGitStore } from './useGitStore';
import { useTerminalStore } from './useTerminalStore';
import {
  clearPlanRuntimeStateSnapshot,
  type ClearPlanRuntimeStateParams,
} from './planRuntimeState';
import { getLocalProjectContextState } from '../services/localProjectContext';
import * as tauriIpc from '../services/tauriIpc';
import {
  getLinkedDeletionSagaGeneration,
  findPersistedTaskConversationId,
  loadLinkedTaskDeletionSagas,
  removeLinkedTaskDeletionSaga,
  startLinkedTaskDeletionSaga,
  upsertLinkedTaskDeletionSaga,
  type LinkedTaskDeletionSaga,
  type LinkedTaskDeletionTarget,
} from '../services/linkedTaskDeletionSaga';
import {
  archivedTaskCleanupIsComplete,
  loadArchivedTaskCleanupSagas,
  removeArchivedTaskCleanupSaga,
  startArchivedTaskCleanupSaga,
  upsertArchivedTaskCleanupSaga,
  type ArchivedTaskCleanupSaga,
  type ArchivedTaskCleanupTarget,
} from '../services/archivedTaskCleanup';
import {
  toBranchWorktreeKey,
} from '../services/implementTaskDerivation';
import {
  ensurePlanIntegrationWorktree,
  resolveStableFallbackBranchesForProject,
} from '../services/planIntegrationWorktreeService';
import {
  resolvePreparedTaskWorktreePath,
  resolveTaskRepositoryPath as resolvePreparedTaskRepositoryPath,
} from '../services/preparedTaskWorktrees';
import {
  archivePlanAndCleanupBranches,
  finalizePlanIntoBaseBranch,
  resumePlanLifecycleSagas,
} from '../services/architectGitFlowService';
import { promoteArchitectTaskContextProjects } from '../services/architectScopePromotionService';
import {
  resolveProjectGitFlowSettings,
  shouldSyncTargetBranchBeforeFinish,
} from '../services/architectGitNaming';
import { commitArchitectPlanMetadata, getArchitectPlan, readArchitectPlanSnapshot, getArchitectPlanCrudCapabilities, getGitFlowBaseBranch, resolveTargetBranch, updateArchitectPlan, mutateArchitectPlanTaskStatus, writeArchitectTaskExecution } from '../services/architectPlanService';
import { persistArchitectPlanMergeWorkflowSession } from '../services/architectPlanRuntimeService';
import {
  deriveFallbackImplementTasks,
  isPlanFinalizationTask,
  taskMatchesProjectId,
  type CatalogedImplementTask,
  type ImplementTaskPlanSummary,
} from '../services/implementTaskCatalog';
import { getScopedProjectIds } from '../services/globalProjects';
import { retargetTaskForProjectSelection } from '../services/projectIdentityReconciliation';
import {
  commitManualFeatureMetadata,
  removeManualFeatureMetadata,
  syncManualFeatureMetadataFromTask,
} from '../services/manualFeatureMetadataService';
import { isManualDraftPendingInitialization } from '../services/manualDraftInitialization';
import { assertPilotTaskActionAllowed } from '../services/macroPilot/actionReservations';
export { getPlanActivationCandidateTask } from '../services/planActivationCandidate';
import {
  buildInitialPlanFinalizationRuntimeState,
  buildPlanFinalizationTaskId,
  mergePlanFinalizationRuntimeState,
  type PlanFinalizationRuntimeState,
} from '../services/planFinalization';
import { loadOpenTaskTodosForCompletion } from '../services/taskTodoToolService';
import {
  loadMissingRequiredArtifactsForCompletion,
  loadUnvalidatedCurrentTaskArtifactsForCompletion,
} from '../services/architectPlanArtifactService';
import { buildInitialMergeWorkflowRuntimeState, buildMergeWorkflowFailureState, mergeMergeWorkflowRuntimeState, isMergeWorkflowFileConflictRepository, isMergeWorkflowStagedResolutionRepository, type MergeWorkflowKind, type MergeWorkflowResolutionAction, type MergeWorkflowRepositoryResult, type MergeWorkflowRuntimeState } from '../services/mergeWorkflow';
import {
  buildMergeWorkflowRuntimeFromPersistedSession,
  overlayPersistedMergeWorkflowSession,
  summarizePersistedMergeWorkflowSession,
  toPersistedMergeWorkflowSession,
  type PersistedMergeWorkflowSession,
} from '../services/mergeWorkflowPersistence';
import {
  getTaskProjectCommand,
  loadTaskProjectCommandRegistry,
} from '../services/taskProjectCommands';
import { createProjectCommandComposition } from '../composition/taskCommandComposition';
import { MissingProjectCommandError, validateTaskCommandAdmission, type TaskCommandRunState, type TaskCommandRunResult } from '../services/taskProjectCommandWorkflow';
import type { InternalAgentProfile } from '../services/internalAgentProfile';
import { resolveMergeWorkflowActivationContext, sendMergeWorkflowConflictPrompt } from '../services/mergeWorkflowRuntime';
import { resolveStandaloneTargetBranchName } from '../services/standaloneTargetBranch';
import { isStandaloneTaskKindCreatable } from '../services/standaloneTaskKinds';
import {
  resolveProjectExecutionMode,
  type ResolvedProjectExecutionMode,
} from '../services/projectExecutionMode';
import { notify } from '../components/ui/toastService';
import { devLogger } from '../utils/devLogger';

type TaskSource = 'architect' | 'mixed' | 'fallback' | 'empty';

export interface SuccessfulTaskCatalogLoad {
  loadId: string;
  revision: number;
  selectedGroupId: string | null;
  selectedProjectId: string | null;
  taskIds: string[];
}

let successfulTaskCatalogLoadSequence = 0;

const createSuccessfulTaskCatalogLoadId = (): string =>
  typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${++successfulTaskCatalogLoadSequence}`;

export interface MergeWorkflowAutomaticResolutionResult {
  conversationId: string | null;
  autoResolvedRepositoryCount: number;
  remainingBlockedRepositoryCount: number;
}

export interface MergeWorkflowManualResolutionStartResult {
  workflowSession?: tauriIpc.GitWorkflowSessionDto;
  status: 'merged' | 'conflicted' | string;
  conflictFiles: string[];
  output: string;
}

export type MergeWorkflowBlockerResolutionAction = MergeWorkflowResolutionAction;

export interface TaskMissingBaseBranchIssue {
  kind: 'missing_base_branch';
  taskId: string;
  projectId: string;
  repoPath: string;
  targetBranchName: string;
  missingRef: string;
  message: string;
}

let appSyncUnsubscribe: (() => void) | null = null;
const mergeWorkflowRepositoryOperations = new Map<string, Promise<void>>();

const serializeMergeWorkflowRepositoryOperation = async <T>(
  repository: Pick<MergeWorkflowRepositoryResult, 'repoPath' | 'targetBranchName'>,
  operation: () => Promise<T>,
): Promise<T> => {
  const key = `${repository.repoPath}::${repository.targetBranchName}`;
  const previous = mergeWorkflowRepositoryOperations.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  mergeWorkflowRepositoryOperations.set(key, current);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (mergeWorkflowRepositoryOperations.get(key) === current) {
      mergeWorkflowRepositoryOperations.delete(key);
    }
  }
};
const getRemoteTaskActionUnavailableMessage = (): string =>
  REMOTE_UNSUPPORTED_IN_REMOTE_MODE_MESSAGE;

const canUseTaskMutationRuntime = (): boolean => getServiceRuntimeCapabilities().taskMutation;
const canUseImplementExecutionRuntime = (): boolean =>
  getServiceRuntimeCapabilities().implementExecution;
const canUseTaskCommandRuntime = (): boolean =>
  getServiceRuntimeCapabilities().taskProjectCommands;

const normalizeBranchName = (value?: string): string => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || 'work';
};

const retargetTaskForCurrentAppScope = <TTask extends CatalogedImplementTask>(
  task: TTask
): TTask => {
  const appState = useAppStore.getState();
  return retargetTaskForProjectSelection(task, {
    standaloneProjects: appState.standaloneProjects,
    projectGroups: appState.projectGroups,
    selectedGroupId: appState.selectedGroupId,
    selectedProjectId: appState.selectedProjectId,
  });
};

const getExecutionTargets = (task: CatalogedImplementTask): TaskExecutionTarget[] => {
  if (task.draft) {
    return [];
  }

  if (task.execution_targets?.length) {
    return task.execution_targets;
  }

  if (!task.project_id) {
    return [];
  }

  return [{
    projectId: task.project_id,
    branchName: task.assigned_branch,
    executionKind: 'worktree',
    worktreeKey: toBranchWorktreeKey(task.project_id, task.assigned_branch),
  }];
};

/** Ordered execution targets shared by command confirmation and execution. */
export const getTaskCommandTargets = getExecutionTargets;

const getPrimaryExecutionTarget = (task: CatalogedImplementTask): TaskExecutionTarget | null => {
  return getExecutionTargets(task)[0] || null;
};

const resolveExecutionTargetMode = (target: TaskExecutionTarget) => {
  const project = useAppStore.getState().getProjectById(target.projectId);
  return resolveProjectExecutionMode({ project, target });
};

const isDirectCheckpointCleanupTarget = (target: TaskExecutionTarget): boolean => {
  if (isDirectEditTarget(target)) return true;
  const project = useAppStore.getState().getProjectById(target.projectId);
  return Boolean(target.checkpointId) && project?.gitSetupState === 'not_git';
};

const tTask = (key: string, fallback: string, options?: Record<string, unknown>): string =>
  i18n.t(key, { defaultValue: fallback, ...(options || {}) });

const formatProjectExecutionError = (
  resolution: ResolvedProjectExecutionMode,
): string => {
  if (resolution.mode !== 'blocked') {
    return tTask(
      'implement.errors.projectExecutionInvalid',
      'The task execution metadata conflicts with the current project state. Reopen the project settings before retrying.',
    );
  }
  if (resolution.reason === 'initial_commit_missing') {
    return tTask(
      'implement.errors.projectExecutionInitialCommitMissing',
      'Create the initial commit from the project settings before continuing.',
    );
  }
  if (resolution.reason === 'project_read_only') {
    return tTask(
      'implement.errors.projectExecutionReadOnly',
      'Change the project access setting before continuing.',
    );
  }
  return tTask(
    'implement.errors.projectExecutionBlocked',
    'Initialize Git or enable direct editing in the project settings before continuing.',
  );
};

const isDirectEditTarget = (target: TaskExecutionTarget): boolean =>
  resolveExecutionTargetMode(target).mode === 'direct';

const isGitExecutionTarget = (target: TaskExecutionTarget): boolean =>
  resolveExecutionTargetMode(target).mode === 'git';

const assertExecutionTargetRunnable = (target: TaskExecutionTarget): void => {
  const resolution = resolveExecutionTargetMode(target);
  if (resolution.mode === 'git' || resolution.mode === 'direct') {
    return;
  }
  throw new Error(
    formatProjectExecutionError(resolution),
  );
};

const isDirectTask = (task: CatalogedImplementTask): boolean => {
  if (task.task_source !== 'standalone') return false;
  if (task.task_kind === 'direct') return true;
  const targets = getExecutionTargets(task);
  if (targets.length === 0) return false;
  return targets.every(isDirectEditTarget);
};

const isRepositoryRootTarget = (target: TaskExecutionTarget): boolean =>
  target.executionKind === 'repository_root';

const getTaskExecutionModesByProjectId = (
  task: CatalogedImplementTask
): Record<string, 'git' | 'direct'> =>
  Object.fromEntries(
    getExecutionTargets(retargetTaskForCurrentAppScope(task)).flatMap((target) => {
      const resolution = resolveExecutionTargetMode(target);
      return resolution.mode === 'git' || resolution.mode === 'direct'
        ? [[target.projectId, resolution.mode] as const]
        : [];
    })
  );

const isDirectCheckpointCleanupTask = (task: CatalogedImplementTask): boolean => {
  if (task.task_source !== 'standalone') return false;
  const targets = getExecutionTargets(task);
  return targets.length > 0 && targets.every(isDirectCheckpointCleanupTarget);
};

const DIRECT_DRAFT_REVERT_SAGA_TARGET = '@direct-draft-revert';

const getTaskIntegrationBranch = (
  task: CatalogedImplementTask,
  target: TaskExecutionTarget
): string | null => {
  // Planned tasks integrate into the plan branch first; standalone work merges
  // directly into the configured project development branch.
  if (target.planBranchName) {
    return target.planBranchName;
  }
  if (task.task_source === 'architect') {
    return null;
  }
  return resolveStandaloneTargetBranchName(task, target);
};

const getPreferredExecutionTarget = (
  task: CatalogedImplementTask,
  preferredProjectId?: string | null
): TaskExecutionTarget | null => {
  const executionTargets = getExecutionTargets(task);
  if (executionTargets.length === 0) {
    return null;
  }

  if (preferredProjectId) {
    const matchingTarget = executionTargets.find((target) => target.projectId === preferredProjectId);
    if (matchingTarget) {
      return matchingTarget;
    }
  }

  return executionTargets[0] || null;
};

const isManualStandaloneTask = (task: CatalogedImplementTask): boolean =>
  task.task_source === 'standalone' && task.standalone_kind === 'manual_feature';

const deleteManualFeatureDraftDurably = async (
  taskId: string,
  taskLifecycleLeaseId?: string | null,
): Promise<void> => {
  const confirmedAbsent = await tauriIpc.workspaceDeleteManualFeatureDraft({
    taskId,
    taskLifecycleLeaseId,
  });
  if (confirmedAbsent !== true) {
    throw new Error(
      `La suppression durable du brouillon ${taskId} n'a pas confirmé la disparition de la tâche.`,
    );
  }
};

const isTaskArchived = (task: Pick<CatalogedImplementTask, 'archived_at'>): boolean =>
  Boolean(task.archived_at);

const isPlanFinalizationRuntimeTask = (
  task: Pick<CatalogedImplementTask, 'task_source'> | null | undefined
): boolean => (task ? isPlanFinalizationTask(task) : false);

const createTaskTodosBlockedError = (
  openTodos: NonNullable<CatalogedImplementTask['todos']>
): Error | null => {
  if (openTodos.length === 0) {
    return null;
  }
  const labels = openTodos.map((todo) => todo.title).join(', ');
  return new Error(
    tTask(
      'implement.errors.taskTodosOpenForComplete',
      'Cannot complete task while todos remain open: {{todos}}',
      { todos: labels }
    )
  );
};

const createTaskTodosBlockedErrorFromPlan = async (
  task: Pick<
    CatalogedImplementTask,
    | 'id'
    | 'title'
    | 'task_source'
    | 'plan_id'
    | 'plan_storage_branch'
    | 'plan_target_branch'
    | 'todos'
  >
): Promise<Error | null> => {
  const openTodos = await loadOpenTaskTodosForCompletion(task, getArchitectPlan);
  return createTaskTodosBlockedError(openTodos);
};

const createTaskArtifactsBlockedErrorFromPlan = async (
  task: Pick<
    CatalogedImplementTask,
    | 'id'
    | 'task_source'
    | 'plan_id'
    | 'plan_storage_branch'
    | 'plan_target_branch'
    | 'project_id'
    | 'project_ids'
    | 'execution_targets'
  >
): Promise<Error | null> => {
  const missingArtifacts = await loadMissingRequiredArtifactsForCompletion(task, getArchitectPlan);
  if (missingArtifacts.length === 0) {
    const unvalidatedArtifacts = await loadUnvalidatedCurrentTaskArtifactsForCompletion(task, getArchitectPlan);
    if (unvalidatedArtifacts.length === 0) {
      return null;
    }
    const labels = unvalidatedArtifacts.map((artifact) => artifact.title).join(', ');
    return new Error(
      tTask(
        'implement.errors.taskArtifactsUnvalidatedForComplete',
        'Cannot complete task while produced artifacts remain unvalidated: {{artifacts}}',
        { artifacts: labels }
      )
    );
  }
  const labels = missingArtifacts.map((artifact) => artifact.contract.title).join(', ');
  return new Error(
    tTask(
      'implement.errors.taskArtifactsMissingForComplete',
      'Cannot complete task while required artifacts are missing: {{artifacts}}',
      { artifacts: labels }
    )
  );
};

const getTaskPlanStorageBranch = (
  task: Pick<CatalogedImplementTask, 'plan_storage_branch' | 'plan_target_branch'>
): string => resolveTargetBranch(task.plan_storage_branch || task.plan_target_branch || getGitFlowBaseBranch());

const findPlanSummaryForTask = (
  summaries: ImplementTaskPlanSummary[],
  task: Pick<CatalogedImplementTask, 'plan_id' | 'plan_storage_branch' | 'plan_target_branch'>,
): ImplementTaskPlanSummary | undefined => {
  const locatorKey = toPlanLocatorKey({
    branchName: getTaskPlanStorageBranch(task),
    planId: task.plan_id,
  });
  return summaries.find((summary) => summary.locatorKey === locatorKey);
};

const createInitialMergeWorkflowStateForTask = (
  task: Pick<CatalogedImplementTask, 'id' | 'task_source'>
): MergeWorkflowRuntimeState =>
  buildInitialMergeWorkflowRuntimeState({
    taskId: task.id,
    kind: isPlanFinalizationRuntimeTask(task)
      ? 'plan_finalization'
      : 'task_completion',
  });

const createPlanFinalizationRuntimeState = (
  task: Pick<CatalogedImplementTask, 'plan_id' | 'plan_storage_branch' | 'plan_target_branch'>
): PlanFinalizationRuntimeState =>
  buildInitialPlanFinalizationRuntimeState({
    planId: task.plan_id,
    branchName: getTaskPlanStorageBranch(task),
  });

const toPlanFinalizationRepositoryResult = (
  repository: MergeWorkflowRepositoryResult
): PlanFinalizationRuntimeState['repositories'][number] => ({
  id: repository.id,
  projectId: repository.projectId,
  repoPath: repository.repoPath,
  planBranchName: repository.sourceBranchName,
  baseBranchName: repository.targetBranchName,
  isClean: repository.isClean,
  hasChanges: repository.hasChanges,
  mergeable: repository.mergeable,
  conflictFiles: repository.conflictFiles,
  mergeInProgress: repository.mergeInProgress,
  diff: repository.diff,
  checkStatus: repository.checkStatus,
  blockingKind: repository.blockingKind,
  nextAction: repository.nextAction,
  blockingReason: repository.blockingReason,
});

const toPlanFinalizationRuntimeFromMergeWorkflow = (
  task: Pick<CatalogedImplementTask, 'plan_id' | 'plan_storage_branch' | 'plan_target_branch' | 'plan_title' | 'title'>,
  runtime: MergeWorkflowRuntimeState | null | undefined
): PlanFinalizationRuntimeState => {
  const branchName = getTaskPlanStorageBranch(task);
  const fallback = buildInitialPlanFinalizationRuntimeState({
    planId: task.plan_id,
    branchName,
  });

  if (!runtime) {
    return fallback;
  }

  return {
    planId: task.plan_id,
    branchName,
    phase: runtime.phase,
    taskStatus: runtime.taskStatus,
    review: runtime.review
      ? {
          plan: {
            id: task.plan_id,
            title: runtime.review.planTitle || runtime.review.title || task.plan_title || task.title,
            targetBranch: runtime.review.targetBranch || branchName,
          } as NonNullable<PlanFinalizationRuntimeState['review']>['plan'],
          tasks: [],
          repositories: runtime.repositories.map(toPlanFinalizationRepositoryResult),
        }
      : null,
    repositories: runtime.repositories.map(toPlanFinalizationRepositoryResult),
    blockedRepositories: runtime.blockedRepositories.map(
      toPlanFinalizationRepositoryResult
    ),
    message: runtime.message,
    lastLoadedAt: runtime.lastLoadedAt,
  };
};

export interface TaskLifecycleCapabilities {
  isPublished: boolean;
  canRename: boolean;
  canDelete: boolean;
  canArchive: boolean;
  canRestore: boolean;
  canReopen: boolean;
  deleteBlockReason: string | null;
}

const resolveTaskRepositoryPath = (
  projectId: string,
  explicitRepoPath?: string | null
): string | null =>
  useAppStore.getState().getProjectById(projectId)?.path || explicitRepoPath || null;

const getExecutionTargetsWithRepoPaths = (
  task: CatalogedImplementTask
): Array<TaskExecutionTarget & { repoPath: string }> => {
  const executionTask = retargetTaskForCurrentAppScope(task);
  return getExecutionTargets(executionTask)
    .map((target) => {
      const repoPath = resolveTaskRepositoryPath(target.projectId, target.repoPath);
      return repoPath ? { ...target, repoPath } : null;
    })
    .filter((target): target is TaskExecutionTarget & { repoPath: string } => Boolean(target));
};

export interface TaskPilotMutationOptions {
  signal?: AbortSignal;
  pilotActionToken?: symbol;
  beforeEffect?: () => Promise<void>;
}

const assertLifecycleGitTargetsSafe = async (
  targets: Array<TaskExecutionTarget & { repoPath: string }>,
  worktreePaths: Record<string, string>,
  pilotOnly = false,
): Promise<void> => {
  for (const target of targets) {
    const inspection = pilotOnly ? await tauriIpc.gitWorktreeInspect({
      repoPath: target.repoPath, taskId: target.worktreeKey, branchName: target.branchName, readOnly: true,
    }) : null;
    if (inspection && inspection.status !== 'absent' &&
        (inspection.status !== 'ready' || inspection.branchName !== target.branchName || inspection.isDirty !== false)) {
      throw new Error('Task worktree requires desktop inspection before cleanup.');
    }
    const worktreePath = inspection ? (inspection.status === 'ready' ? inspection.worktreePath : null) : worktreePaths[target.worktreeKey];
    if (!worktreePath) continue;
    const status = await tauriIpc.gitStatus(worktreePath);
    if (!status.is_clean) {
      throw new Error(
        `Impossible de supprimer ${target.branchName} : le worktree contient des changements locaux. Validez-les ou mettez-les de côté, puis réessayez.`,
      );
    }
    if (status.ahead > 0) {
      throw new Error(
        `Impossible de supprimer ${target.branchName} : la branche contient ${status.ahead} commit(s) local(aux) non publié(s). Publiez ou fusionnez-les, puis réessayez.`,
      );
    }
  }
};

interface DurableTaskGitCleanupIdentity {
  branchExisted: boolean;
  expectedCommit: string | null;
  expectedWorktreePath: string | null;
  worktreeRemoved: boolean;
}

const captureDurableTaskGitCleanupIdentities = async (
  targets: Array<TaskExecutionTarget & { repoPath: string }>,
  pilotOnly = false,
): Promise<Map<string, DurableTaskGitCleanupIdentity>> => new Map(
  await Promise.all(targets.map(async (target) => {
    const inspection = await tauriIpc.gitWorktreeInspect({
      ...(pilotOnly ? { readOnly: true } : {}),
      repoPath: target.repoPath,
      taskId: target.worktreeKey,
      branchName: target.branchName,
    });
    const branches = await tauriIpc.gitBranchList(target.repoPath);
    const branch = branches.local.find((candidate) => candidate.name === target.branchName);
    const worktreeRemoved = inspection.status === 'absent';
    if (!worktreeRemoved && !branch) {
      throw new Error(
        `Impossible de préparer le nettoyage de ${target.branchName} : son worktree existe sans branche locale vérifiable.`,
      );
    }
    if (inspection.status === 'invalid_repo') {
      throw new Error(
        `Impossible de préparer le nettoyage de ${target.branchName} : le dépôt Git n'est pas valide.`,
      );
    }
    return [target.worktreeKey, {
      branchExisted: Boolean(branch),
      expectedCommit: branch?.commit ?? null,
      expectedWorktreePath: worktreeRemoved ? null : inspection.worktreePath,
      worktreeRemoved,
    }] as const;
  })),
);

const assertDurableTaskGitCleanupIdentity = (
  target: Pick<LinkedTaskDeletionTarget, 'branchName' | 'branchExisted' | 'branchRemoved' | 'expectedCommit' |
    'expectedWorktreePath' | 'worktreeRemoved'>,
): void => {
  if (!target.worktreeRemoved && (
    typeof target.expectedCommit !== 'string' ||
    typeof target.expectedWorktreePath !== 'string'
  )) {
    throw new Error(
      `Le journal de suppression de ${target.branchName} ne contient pas l'identité Git du worktree. La suppression reste bloquée.`,
    );
  }
  if (target.branchExisted && !target.branchRemoved && typeof target.expectedCommit !== 'string') {
    throw new Error(
      `Le journal de suppression de ${target.branchName} ne contient pas l'identité du commit. La suppression reste bloquée.`,
    );
  }
};

const mergeArchivedCleanupIntoLinkedDeletion = (
  saga: LinkedTaskDeletionSaga,
  cleanup: ArchivedTaskCleanupSaga,
): LinkedTaskDeletionSaga => {
  const linkedTargets = saga.executionTargets ?? [];
  const cleanupByWorktreeKey = new Map(
    cleanup.targets.map((target) => [target.worktreeKey, target] as const),
  );
  const mergedTargets = linkedTargets.map((target) => {
    const archivedTarget = cleanupByWorktreeKey.get(target.worktreeKey);
    if (!archivedTarget || target.cleanupKind === 'direct') return target;
    cleanupByWorktreeKey.delete(target.worktreeKey);
    return {
      ...target,
      repoPath: archivedTarget.repoPath,
      branchName: archivedTarget.branchName,
      branchExisted: archivedTarget.branchExisted ?? true,
      expectedCommit: archivedTarget.expectedCommit,
      expectedWorktreePath: archivedTarget.expectedWorktreePath,
      worktreeRemoved: target.worktreeRemoved || archivedTarget.worktreeRemoved,
      branchRemoved: target.branchRemoved || archivedTarget.branchRemoved,
      cleanupKind: 'git' as const,
    };
  });
  for (const target of cleanupByWorktreeKey.values()) {
    mergedTargets.push({
      worktreeKey: target.worktreeKey,
      repoPath: target.repoPath,
      branchName: target.branchName,
      branchExisted: target.branchExisted ?? true,
      expectedCommit: target.expectedCommit,
      expectedWorktreePath: target.expectedWorktreePath,
      worktreeRemoved: target.worktreeRemoved,
      branchRemoved: target.branchRemoved,
      cleanupKind: 'git',
    });
  }
  return {
    ...saga,
    archivedCleanupOperationId: cleanup.operationId,
    archivedCleanupCreatedAt: cleanup.createdAt,
    executionTargets: mergedTargets,
    updatedAt: new Date().toISOString(),
  };
};

const transferArchivedCleanupToLinkedDeletion = async (
  initialSaga: LinkedTaskDeletionSaga,
): Promise<LinkedTaskDeletionSaga> => {
  let saga = initialSaga;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const cleanup = (await loadArchivedTaskCleanupSagas()).find(
      (candidate) => candidate.taskId === saga.taskId,
    );
    if (!cleanup) return saga;
    saga = mergeArchivedCleanupIntoLinkedDeletion(saga, cleanup);
    await upsertLinkedTaskDeletionSaga(saga);
    await removeArchivedTaskCleanupSaga(cleanup.taskId, cleanup.operationId);
  }
  throw new Error(
    'Le nettoyage de la tâche archivée change trop souvent pour être transféré vers sa suppression.',
  );
};

const resumeLinkedTaskGitCleanup = async (
  saga: LinkedTaskDeletionSaga,
  beforeEffect?: () => Promise<void>,
  pilotOnly = false,
): Promise<LinkedTaskDeletionSaga> => {
  if (!Array.isArray(saga.executionTargets)) {
    throw new Error(
      "Le journal de suppression de cette tâche est trop ancien pour vérifier ses ressources Git. La suppression reste bloquée jusqu'à sa réparation.",
    );
  }
  let current: LinkedTaskDeletionSaga & {
    executionTargets: NonNullable<LinkedTaskDeletionSaga['executionTargets']>;
  } = { ...saga, executionTargets: saga.executionTargets };
  for (const target of current.executionTargets) {
    if (target.cleanupKind === 'direct') {
      if (!target.checkpointRemoved) {
        if (!target.checkpointId) {
          throw new Error(
            'Le journal de suppression ne contient pas l’identifiant du checkpoint direct.',
          );
        }
        await beforeEffect?.();
        await tauriIpc.directCheckpointRemove({
          taskId: current.taskId,
          checkpointId: target.checkpointId,
          projectPath: target.repoPath,
        });
        current = {
          ...current,
          updatedAt: new Date().toISOString(),
          executionTargets: current.executionTargets.map((candidate) =>
            candidate.worktreeKey === target.worktreeKey
              ? { ...candidate, checkpointRemoved: true }
              : candidate,
          ),
        };
        await beforeEffect?.();
        await upsertLinkedTaskDeletionSaga(current);
      }
      continue;
    }
    assertDurableTaskGitCleanupIdentity(target);
    if (!target.worktreeRemoved) {
      const inspectWorktree = () =>
        tauriIpc.gitWorktreeInspect({
          ...(pilotOnly ? { readOnly: true } : {}),
          repoPath: target.repoPath,
          taskId: target.worktreeKey,
          branchName: target.branchName,
        });
      let inspection = await inspectWorktree();
      if (inspection.status !== 'absent') {
        try {
          await beforeEffect?.();
          await tauriIpc.gitWorktreeRemove({
            ...(pilotOnly ? { pilotOnly: true } : {}),
            repoPath: target.repoPath,
            taskId: target.worktreeKey,
            force: false,
            branchName: target.branchName,
            expectedCommit: target.expectedCommit,
            expectedWorktreePath: target.expectedWorktreePath,
          });
        } catch (error) {
          inspection = await inspectWorktree();
          if (inspection.status !== 'absent') {
            throw error;
          }
        }
      }
      current = {
        ...current,
        updatedAt: new Date().toISOString(),
        executionTargets: current.executionTargets.map((candidate) =>
          candidate.worktreeKey === target.worktreeKey
            ? { ...candidate, worktreeRemoved: true }
            : candidate,
        ),
      };
      await beforeEffect?.();
      await upsertLinkedTaskDeletionSaga(current);
    }
    const updatedTarget = current.executionTargets?.find(
      (candidate) => candidate.worktreeKey === target.worktreeKey,
    );
    if (updatedTarget?.branchExisted && !updatedTarget.branchRemoved) {
      const branchExists = async () =>
        (await tauriIpc.gitBranchList(updatedTarget.repoPath)).local.some(
          (branch) => branch.name === updatedTarget.branchName,
        );
      if (await branchExists()) {
        try {
          await beforeEffect?.();
          await tauriIpc.gitBranchDelete({
            ...(pilotOnly ? { pilotOnly: true } : {}),
            repoPath: updatedTarget.repoPath,
            branchName: updatedTarget.branchName,
            force: false,
            expectedCommit: updatedTarget.expectedCommit,
          });
        } catch (error) {
          if (await branchExists()) {
            throw error;
          }
        }
      }
      current = {
        ...current,
        updatedAt: new Date().toISOString(),
        executionTargets: current.executionTargets.map((candidate) =>
          candidate.worktreeKey === updatedTarget.worktreeKey
            ? { ...candidate, branchRemoved: true }
            : candidate,
        ),
      };
      await beforeEffect?.();
      await upsertLinkedTaskDeletionSaga(current);
    }
  }
  return current;
};

const updateArchivedCleanupTarget = (
  saga: ArchivedTaskCleanupSaga,
  worktreeKey: string,
  update: (target: ArchivedTaskCleanupTarget) => ArchivedTaskCleanupTarget,
): ArchivedTaskCleanupSaga => ({
  ...saga,
  updatedAt: new Date().toISOString(),
  targets: saga.targets.map((target) =>
    target.worktreeKey === worktreeKey ? update(target) : target,
  ),
});

const runArchivedTaskCleanup = async (
  initialSaga: ArchivedTaskCleanupSaga,
  assertCurrent?: (saga: ArchivedTaskCleanupSaga) => Promise<void> | void,
): Promise<ArchivedTaskCleanupSaga | null> => {
  let saga = initialSaga;
  if (!saga.archiveToken) {
    const message = 'Le nettoyage attend un jeton d’archive durable.';
    saga = {
      ...saga,
      updatedAt: new Date().toISOString(),
      lastError: message,
      targets: saga.targets.map((target) => ({
        ...target,
        state: 'failed',
        lastError: message,
      })),
    };
    await upsertArchivedTaskCleanupSaga(saga);
    return saga;
  }
  for (const target of saga.targets) {
    try {
      assertDurableTaskGitCleanupIdentity({
        ...target,
        branchExisted: target.branchExisted ?? true,
      });
    } catch (error) {
      const message = toServiceError(error).message;
      saga = updateArchivedCleanupTarget(saga, target.worktreeKey, (current) => ({
        ...current,
        state: 'failed',
        lastError: message,
      }));
      await upsertArchivedTaskCleanupSaga({ ...saga, lastError: message });
      continue;
    }
    if (!target.worktreeRemoved) {
      try {
        const inspection = await tauriIpc.gitWorktreeInspect({
          repoPath: target.repoPath,
          taskId: target.worktreeKey,
          branchName: target.branchName,
        });
        if (inspection.status === 'absent') {
          saga = updateArchivedCleanupTarget(saga, target.worktreeKey, (current) => ({
            ...current,
            worktreeRemoved: true,
            worktreePath: inspection.worktreePath || current.worktreePath,
            state: 'pending',
            lastError: undefined,
          }));
          await upsertArchivedTaskCleanupSaga(saga);
        } else if (inspection.isDirty) {
          const message = `Le worktree ${inspection.worktreePath} contient des changements locaux.`;
          saga = updateArchivedCleanupTarget(saga, target.worktreeKey, (current) => ({
            ...current,
            worktreePath: inspection.worktreePath || current.worktreePath,
            state: 'dirty',
            lastError: message,
          }));
          await upsertArchivedTaskCleanupSaga({ ...saga, lastError: message });
          continue;
        } else {
          await assertCurrent?.(saga);
          await tauriIpc.gitWorktreeRemove({
            repoPath: target.repoPath,
            taskId: target.worktreeKey,
            force: false,
            branchName: target.branchName,
            archiveTaskId: saga.taskId,
            archiveToken: saga.archiveToken,
            expectedCommit: target.expectedCommit,
            expectedWorktreePath: target.expectedWorktreePath,
          });
          saga = updateArchivedCleanupTarget(saga, target.worktreeKey, (current) => ({
            ...current,
            worktreeRemoved: true,
            worktreePath: inspection.worktreePath || current.worktreePath,
            state: 'pending',
            lastError: undefined,
          }));
          await upsertArchivedTaskCleanupSaga(saga);
        }
      } catch (error) {
        const message = toServiceError(error).message;
        let inspectionAfterFailure: Awaited<ReturnType<typeof tauriIpc.gitWorktreeInspect>> | null = null;
        try {
          inspectionAfterFailure = await tauriIpc.gitWorktreeInspect({
            repoPath: target.repoPath,
            taskId: target.worktreeKey,
            branchName: target.branchName,
          });
        } catch {
          // Keep the original mutation error when the reconciliation read also fails.
        }
        if (inspectionAfterFailure?.status === 'absent') {
          await assertCurrent?.(saga);
          saga = updateArchivedCleanupTarget(saga, target.worktreeKey, (current) => ({
            ...current,
            worktreeRemoved: true,
            worktreePath: inspectionAfterFailure?.worktreePath || current.worktreePath,
            state: 'pending',
            lastError: undefined,
          }));
          await upsertArchivedTaskCleanupSaga(saga);
        } else {
          saga = updateArchivedCleanupTarget(saga, target.worktreeKey, (current) => ({
            ...current,
            worktreePath: inspectionAfterFailure?.worktreePath || current.worktreePath,
            state: 'failed',
            lastError: message,
          }));
          await upsertArchivedTaskCleanupSaga({ ...saga, lastError: message });
          continue;
        }
      }
    }

    const currentTarget = saga.targets.find(
      (candidate) => candidate.worktreeKey === target.worktreeKey,
    );
    if (!currentTarget?.worktreeRemoved || currentTarget.branchRemoved) {
      continue;
    }
    try {
      await assertCurrent?.(saga);
      const branches = await tauriIpc.gitBranchList(currentTarget.repoPath);
      if ((branches.local || []).some((branch) => branch.name === currentTarget.branchName)) {
        await assertCurrent?.(saga);
        await tauriIpc.gitBranchDelete({
          repoPath: currentTarget.repoPath,
          branchName: currentTarget.branchName,
          force: false,
          archiveTaskId: saga.taskId,
          archiveToken: saga.archiveToken,
          expectedCommit: currentTarget.expectedCommit,
        });
      }
      saga = updateArchivedCleanupTarget(saga, currentTarget.worktreeKey, (current) => ({
        ...current,
        branchRemoved: true,
        state: 'pending',
        lastError: undefined,
      }));
      await upsertArchivedTaskCleanupSaga(saga);
    } catch (error) {
      const message = toServiceError(error).message;
      let branchRemoved = false;
      try {
        const branches = await tauriIpc.gitBranchList(currentTarget.repoPath);
        branchRemoved = !(branches.local || [])
          .some((branch) => branch.name === currentTarget.branchName);
      } catch {
        // Keep the original mutation error when the reconciliation read also fails.
      }
      if (branchRemoved) {
        await assertCurrent?.(saga);
        saga = updateArchivedCleanupTarget(saga, currentTarget.worktreeKey, (current) => ({
          ...current,
          branchRemoved: true,
          state: 'pending',
          lastError: undefined,
        }));
        await upsertArchivedTaskCleanupSaga(saga);
      } else {
        saga = updateArchivedCleanupTarget(saga, currentTarget.worktreeKey, (current) => ({
          ...current,
          state: 'failed',
          lastError: message,
        }));
        await upsertArchivedTaskCleanupSaga({ ...saga, lastError: message });
      }
    }
  }

  if (archivedTaskCleanupIsComplete(saga)) {
    await removeArchivedTaskCleanupSaga(saga.taskId, saga.operationId);
    return null;
  }
  return {
    ...saga,
    lastError: saga.targets.find((target) => target.lastError)?.lastError ?? saga.lastError,
  };
};

const findActiveTasksSharingExecutionBranch = (
  task: CatalogedImplementTask,
  tasks: CatalogedImplementTask[]
): CatalogedImplementTask[] => {
  const executionTask = retargetTaskForCurrentAppScope(task);
  if (executionTask.task_source !== 'architect') {
    return [];
  }

  const targetKeys = new Set(
    getExecutionTargets(executionTask)
      .filter(isGitExecutionTarget)
      .map(
        (target) => `${target.projectId}::${normalizeBranchName(target.branchName)}`
      )
  );
  if (targetKeys.size === 0) {
    return [];
  }

  return tasks.filter((candidate) => {
    const executionCandidate = retargetTaskForCurrentAppScope(candidate);
    if (executionCandidate.id === executionTask.id) return false;
    if (candidate.task_source !== 'architect') return false;
    if (candidate.plan_id !== executionTask.plan_id) return false;
    if (candidate.archived_at || candidate.status === 'Completed') return false;

    return getExecutionTargets(executionCandidate)
      .filter(isGitExecutionTarget)
      .some((target) =>
        targetKeys.has(`${target.projectId}::${normalizeBranchName(target.branchName)}`)
      );
  });
};

const assertArchitectTaskBranchIsExclusive = (
  task: CatalogedImplementTask,
  tasks: CatalogedImplementTask[]
): void => {
  const sharingTasks = findActiveTasksSharingExecutionBranch(task, tasks);
  if (sharingTasks.length === 0) {
    return;
  }

  const sharedBranches = Array.from(
    new Set(
      getExecutionTargets(retargetTaskForCurrentAppScope(task))
        .filter(isGitExecutionTarget)
        .map((target) =>
          normalizeBranchName(target.branchName)
        )
    )
  ).join(', ');
  const taskTitles = sharingTasks.map((candidate) => candidate.title).join(', ');

  throw new Error(
    tTask(
      'implement.errors.sharedArchitectTaskBranch',
      'Cannot complete this task because branch {{branchName}} is still assigned to active task(s): {{taskTitles}}. Repair the plan so each task has its own branch before completing.',
      {
        branchName: sharedBranches || task.assigned_branch,
        taskTitles,
      }
    )
  );
};

const buildMergeWorkflowWorkspaceContext = (
  runtime: MergeWorkflowRuntimeState | null | undefined,
  preferredProjectId?: string | null
): {
  activeBranchName: string | null;
  activeRepositoryPath: string | null;
  activeWorkspacePathOverridesByProjectId: Record<string, string>;
} => {
  const repositories = runtime?.repositories ?? [];
  const overrides = Object.fromEntries(
    repositories.map((repository) => [repository.projectId, repository.repoPath])
  );
  const preferredRepository = preferredProjectId
    ? repositories.find((repository) => repository.projectId === preferredProjectId) ?? null
    : null;
  const focusedRepository =
    runtime?.blockedRepositories[0] ??
    preferredRepository ??
    repositories[0] ??
    null;

  return {
    activeBranchName: focusedRepository?.targetBranchName ?? null,
    activeRepositoryPath: focusedRepository?.repoPath ?? null,
    activeWorkspacePathOverridesByProjectId: overrides,
  };
};

const isAutoStashableMergeWorkflowRepository = (
  repository: MergeWorkflowRepositoryResult
): boolean =>
  repository.blockingKind === 'repository_dirty' &&
  repository.nextAction === 'clean_repository' &&
  !repository.mergeInProgress &&
  repository.conflictFiles.length === 0;

const isAbortableMergeWorkflowRepository = (
  repository: MergeWorkflowRepositoryResult
): boolean =>
  (
    repository.blockingKind === 'merge_in_progress' ||
    repository.availableActions.includes('abort_merge')
  ) &&
  repository.mergeInProgress &&
  repository.conflictFiles.length === 0;

const resolveMergeWorkflowBlockers = async (
  runtime: MergeWorkflowRuntimeState,
  task: Pick<CatalogedImplementTask, 'id' | 'title'>,
  action: MergeWorkflowBlockerResolutionAction | null | undefined
): Promise<number> => {
  if (action === 'stash_dirty') {
    const repositories = runtime.blockedRepositories.filter(
      (repository) =>
        isAutoStashableMergeWorkflowRepository(repository) &&
        !isMergeWorkflowStagedResolutionRepository(repository)
    );
    for (const repository of repositories) {
      await tauriIpc.gitStash({
        repoPath: repository.repoPath,
        message: `Macro merge blocker: ${task.title || task.id}`,
      });
    }
    return repositories.length;
  }

  if (action === 'commit_staged_resolution') {
    const repositories = runtime.blockedRepositories.filter(
      isMergeWorkflowStagedResolutionRepository
    );
    for (const repository of repositories) {
      await tauriIpc.gitCommit({
        repoPath: repository.repoPath,
        message: 'chore: apply staged merge resolution',
        stageAll: false,
      });
    }
    return repositories.length;
  }

  if (action === 'revert_dirty') {
    const repositories = runtime.blockedRepositories.filter(
      isAutoStashableMergeWorkflowRepository
    );
    for (const repository of repositories) {
      const status = await tauriIpc.gitStatus(repository.repoPath);
      const paths = Array.from(new Set([
        ...status.staged_files.map((file) => file.path),
        ...status.unstaged_files.map((file) => file.path),
        ...status.untracked_files.map((file) => file.path),
      ]));
      if (paths.length > 0) {
        await tauriIpc.gitRestorePaths({
          repoPath: repository.repoPath,
          paths,
          target: 'staged_and_worktree',
        });
      }
    }
    return repositories.length;
  }

  if (action === 'abort_merge') {
    const repositories = runtime.blockedRepositories.filter(
      isAbortableMergeWorkflowRepository
    );
    for (const repository of repositories) {
      await tauriIpc.gitWorkflow({
        repoPath: repository.repoPath, taskId: task.id,
        sourceBranch: repository.sourceBranchName, targetBranch: repository.targetBranchName, action: 'abort',
        expectedSessionId: repository.workflowSession?.sessionId,
      });
    }
    return repositories.length;
  }

  return 0;
};

const resolveProjectCompletionMergePolicy = (
  projectId: string
): CompletionMergePolicy =>
  resolveProjectGitFlowSettings(
    useAppStore.getState().getProjectById(projectId)?.gitFlowSettings
  ).completionMergePolicy;

const updateMergeWorkflowRuntimeState = (
  current: Record<string, MergeWorkflowRuntimeState>,
  taskId: string,
  patch: Partial<MergeWorkflowRuntimeState> &
    Pick<MergeWorkflowRuntimeState, 'taskId' | 'kind'>
): Record<string, MergeWorkflowRuntimeState> => ({
  ...current,
  [taskId]: mergeMergeWorkflowRuntimeState(current[taskId], patch),
});

const applyTaskStatusLocallyById = (
  tasks: CatalogedImplementTask[],
  taskId: string,
  status: TaskStatus
): CatalogedImplementTask[] =>
  tasks.map((task) => (task.id === taskId ? { ...task, status } : task));

const applyMergeWorkflowRuntimePatch = (
  state: Pick<TaskStore, 'tasks' | 'mergeWorkflowRuntimeByTaskId'>,
  taskId: string,
  patch: Partial<MergeWorkflowRuntimeState> &
    Pick<MergeWorkflowRuntimeState, 'taskId' | 'kind'>
): Pick<TaskStore, 'tasks' | 'mergeWorkflowRuntimeByTaskId'> => {
  const mergeWorkflowRuntimeByTaskId = updateMergeWorkflowRuntimeState(
    state.mergeWorkflowRuntimeByTaskId,
    taskId,
    patch
  );
  const nextTaskStatus =
    mergeWorkflowRuntimeByTaskId[taskId]?.taskStatus ?? 'Pending';

  return {
    tasks: applyTaskStatusLocallyById(state.tasks, taskId, nextTaskStatus),
    mergeWorkflowRuntimeByTaskId,
  };
};

const updatePlanFinalizationRuntimeState = (
  current: Record<string, PlanFinalizationRuntimeState>,
  planId: string,
  patch: Partial<PlanFinalizationRuntimeState> & { branchName: string }
): Record<string, PlanFinalizationRuntimeState> => ({
  ...current,
  [planId]: mergePlanFinalizationRuntimeState(current[planId], {
    planId,
    ...patch,
  }),
});

const applyPlanFinalizationTaskStatusLocally = (
  tasks: CatalogedImplementTask[],
  planId: string,
  status: TaskStatus
): CatalogedImplementTask[] =>
  tasks.map((task) =>
    isPlanFinalizationRuntimeTask(task) && task.plan_id === planId
      ? { ...task, status }
      : task
  );

const applyPlanFinalizationRuntimePatch = (
  state: Pick<TaskStore, 'tasks' | 'planFinalizationRuntimeByPlanId'>,
  planId: string,
  patch: Partial<PlanFinalizationRuntimeState> & { branchName: string }
): Pick<TaskStore, 'tasks' | 'planFinalizationRuntimeByPlanId'> => {
  const planFinalizationRuntimeByPlanId = updatePlanFinalizationRuntimeState(
    state.planFinalizationRuntimeByPlanId,
    planId,
    patch
  );
  const nextTaskStatus = planFinalizationRuntimeByPlanId[planId]?.taskStatus ?? 'Pending';

  return {
    tasks: applyPlanFinalizationTaskStatusLocally(state.tasks, planId, nextTaskStatus),
    planFinalizationRuntimeByPlanId,
  };
};

const syncTaskMergeWorkflowSession = (
  tasks: CatalogedImplementTask[],
  taskId: string,
  session: PersistedMergeWorkflowSession | null
): CatalogedImplementTask[] =>
  tasks.map((task) =>
    task.id === taskId
      ? {
          ...task,
          merge_workflow: session,
          merge_workflow_summary: summarizePersistedMergeWorkflowSession(session),
          status: session?.taskStatus ?? task.status,
        }
      : task
  );

const toWorkspaceManualFeatureMergeWorkflowDto = (
  session: PersistedMergeWorkflowSession | null
): tauriIpc.WorkspaceManualFeatureMergeWorkflowDto | null =>
  session
    ? {
        kind: session.kind,
        phase: session.phase,
        taskStatus: session.taskStatus,
        startedAt: session.startedAt,
        updatedAt: session.updatedAt,
        lastLoadedAt: session.lastLoadedAt,
        message: session.message,
        repositories: session.repositories.map((repository) => ({
          workflowSession: repository.workflowSession,
          repositoryRootPath: repository.repositoryRootPath,
          integrationWorktreePath: repository.integrationWorktreePath,
          mergeInProgress: repository.mergeInProgress,
          id: repository.id,
          projectId: repository.projectId,
          repoPath: repository.repoPath,
          sourceBranchName: repository.sourceBranchName,
          targetBranchName: repository.targetBranchName,
          state: repository.state,
          hadChangesAtStart: repository.hadChangesAtStart,
          mergeAppliedAt: repository.mergeAppliedAt,
          blockingKind: repository.blockingKind,
          blockingReason: repository.blockingReason,
          conflictFiles: repository.conflictFiles,
          dirtyFiles: repository.dirtyFiles,
          ahead: repository.ahead,
          behind: repository.behind,
          isSourcePublished: repository.isSourcePublished,
          mergeStrategy: repository.mergeStrategy,
          recommendedAction: repository.recommendedAction,
          availableActions: repository.availableActions,
        })),
      }
    : null;

const persistMergeWorkflowSessionForTask = async (
  task: CatalogedImplementTask,
  session: PersistedMergeWorkflowSession | null
): Promise<void> => {
  if (!tauriIpc.isTauriAvailable()) {
    return;
  }

  if (task.task_source === 'standalone' && task.standalone_kind === 'manual_feature') {
    await tauriIpc.workspaceUpdateManualFeatureMergeWorkflow({
      taskId: task.id,
      mergeWorkflow: toWorkspaceManualFeatureMergeWorkflowDto(session),
    });
    return;
  }

  if (!task.plan_id || !(task.plan_storage_branch || task.plan_target_branch)) {
    return;
  }

  await persistArchitectPlanMergeWorkflowSession({
    branchName: getTaskPlanStorageBranch(task),
    plan: {
      id: task.plan_id,
      projectId: task.project_id,
      projectIds: task.project_ids,
      executionModesByProjectId: getTaskExecutionModesByProjectId(task),
    },
    taskId: task.id,
    session,
    repoPaths: (task.execution_targets || []).map((target) => target.repoPath),
  });
};

const buildPersistedMergeWorkflowSessionForRuntime = (
  runtime: MergeWorkflowRuntimeState,
  previous?: PersistedMergeWorkflowSession | null
): PersistedMergeWorkflowSession =>
  toPersistedMergeWorkflowSession({
    runtime,
    previous,
  });

const hasPublishedStandaloneBranch = async (task: CatalogedImplementTask, strict = false): Promise<boolean> => {
  if (!tauriIpc.isTauriAvailable() || !isManualStandaloneTask(task) || task.draft || !task.branch_name) {
    return false;
  }

  if (isDirectCheckpointCleanupTask(task)) {
    return false;
  }

  const executionTargets = getExecutionTargetsWithRepoPaths(task).filter(isGitExecutionTarget);
  for (const target of executionTargets) {
    try {
      const branches = await tauriIpc.gitBranchList(target.repoPath);
      const branchName = normalizeBranchName(target.branchName);
      if ((branches.remote || []).some((branch) => branch.name === `origin/${branchName}`)) {
        return true;
      }
    } catch (error) {
      if (strict) throw error;
      // Ignore publication checks for missing or unavailable repositories.
    }
  }

  return false;
};

const resolveStandaloneStartRef = async (
  task: CatalogedImplementTask,
  repoPath: string,
  preferredBaseBranch?: string | null,
  preferredBranchName?: string | null
): Promise<string | null> => {
  if (!isManualStandaloneTask(task) || task.draft) {
    return null;
  }

  const branchName = preferredBranchName
    ? normalizeBranchName(preferredBranchName)
    : task.branch_name
      ? normalizeBranchName(task.branch_name)
      : '';
  if (tauriIpc.isTauriAvailable() && branchName) {
    try {
      const branches = await tauriIpc.gitBranchList(repoPath);
      if ((branches.remote || []).some((branch) => branch.name === `origin/${branchName}`)) {
        return `origin/${branchName}`;
      }
    } catch {
      // Fall back to the configured base branch if the repository is unavailable.
    }
  }

  return resolveStandaloneTargetBranchName(task, {
    targetBranchName: preferredBaseBranch,
  });
};

const resolveTaskStartRef = async (
  task: CatalogedImplementTask,
  target: TaskExecutionTarget,
  repoPath: string
): Promise<string | null> => {
  if (task.task_source === 'architect') {
    return target.planBranchName || null;
  }
  return resolveStandaloneStartRef(task, repoPath, target.targetBranchName, target.branchName);
};

const inspectTargetWorktreePath = async (
  task: CatalogedImplementTask,
  target: TaskExecutionTarget,
  branchWorktrees: Record<string, string>,
  beforeEffect?: () => Promise<void>,
): Promise<string | null> => {
  const preparedPath = await resolvePreparedTaskWorktreePath({
    taskId: task.id,
    target,
    branchWorktrees: beforeEffect ? {} : branchWorktrees,
    getProjectById: useAppStore.getState().getProjectById,
    tauri: beforeEffect ? { ...tauriIpc,
      gitWorktreeInspect: args => tauriIpc.gitWorktreeInspect({ ...args, readOnly: true }),
      directCheckpointEnsure: async args => { await beforeEffect(); return tauriIpc.directCheckpointEnsure(args); },
      workspaceBindManualFeatureDirectCheckpoint: async args => { await beforeEffect(); return tauriIpc.workspaceBindManualFeatureDirectCheckpoint({ ...args, pilotOnly: true }); },
    } : tauriIpc,
  });
  if (!preparedPath && isGitExecutionTarget(target) && !isRepositoryRootTarget(target)) {
    const keys = new Set([target.worktreeKey, `${target.projectId}::${target.branchName}`, target.branchName]);
    useTaskStore.setState((state) => ({
      branchWorktrees: Object.fromEntries(Object.entries(state.branchWorktrees).filter(([key, path]) =>
        !keys.has(key) || path !== branchWorktrees[key],
      )),
    }));
  }
  return preparedPath;
};

const ensureTargetWorktreePath = async (
  task: CatalogedImplementTask,
  target: TaskExecutionTarget,
  branchWorktrees: Record<string, string>,
  onGitEnsureResult?: (createdByThisCall: boolean) => void,
  beforeEffect?: () => Promise<void>,
): Promise<string> => {
  const directProject = useAppStore.getState().getProjectById(target.projectId);
  const targetMode = resolveExecutionTargetMode(target);
  if (targetMode.mode === 'direct') {
    const projectPath = directProject?.path?.trim() || target.repoPath?.trim();
    if (!projectPath) {
      throw toServiceError(
        tTask('implement.errors.cannotResolveTaskProject', 'Cannot resolve project for task {{taskId}}', {
          taskId: task.id,
        })
      );
    }
    await beforeEffect?.();
    await tauriIpc.workspaceSetActiveRoot(projectPath);
    if (!target.checkpointId) {
      const checkpointId = await tauriIpc.directCheckpointResolveId({ taskId: task.id, projectPath });
      await beforeEffect?.();
      // Persist ownership before creating the checkpoint. An interrupted ensure
      // can then be retried through the task's durable identity.
      if (task.task_source === 'architect' && task.plan_id) {
        await updateArchitectPlan({
          branchName: getTaskPlanStorageBranch(task), planId: task.plan_id,
          directCheckpointBinding: { taskId: getTaskBusinessId(task), projectId: target.projectId, checkpointId },
          setActive: false,
        });
      } else if (isManualStandaloneTask(task)) {
        await tauriIpc.workspaceBindManualFeatureDirectCheckpoint({
          taskId: task.id, projectId: target.projectId, checkpointId,
          ...(beforeEffect ? { pilotOnly: true } : {}),
        });
      } else {
        throw new Error('Direct checkpoint binding requires a durable task.');
      }
      target.executionMode = 'direct';
      target.checkpointId = checkpointId;
    }
    await beforeEffect?.();
    await tauriIpc.directCheckpointEnsure({
      taskId: task.id,
      projectPath,
      checkpointId: target.checkpointId,
    });
    return projectPath;
  }
  if (targetMode.mode !== 'git') {
    assertExecutionTargetRunnable(target);
  }

  const inspectedPath = await inspectTargetWorktreePath(task, target, branchWorktrees, beforeEffect);
  if (inspectedPath) {
    return inspectedPath;
  }

  const repoPath = resolvePreparedTaskRepositoryPath(
    target,
    useAppStore.getState().getProjectById
  );
  const fromRef = repoPath ? await resolveTaskStartRef(task, target, repoPath) : null;
  const preferredCommitBranch =
    task.task_source === 'standalone'
      ? resolveStandaloneTargetBranchName(task, target, {
          fallbackToGlobalBaseBranch: false,
        })
      : null;
  const fallbackBranches = resolveStableFallbackBranchesForProject({
    projectId: target.projectId,
    getProjectById: useAppStore.getState().getProjectById,
    getGitFlowBaseBranch,
    extraBranches: [
      target.targetBranchName,
      preferredCommitBranch,
      target.planBranchName,
    ],
  });
  await beforeEffect?.();
  const pilotResult = beforeEffect && repoPath ? await tauriIpc.gitWorktreeCreate({
    repoPath, taskId: target.worktreeKey, branchName: target.branchName, fromRef, pilotOnly: true,
  }) : null;
  if (beforeEffect && !pilotResult) throw new Error('content_unavailable');
  const ensured = pilotResult ? {
    worktreePath: pilotResult.worktreePath,
    status: pilotResult.status,
  } : await useGitStore
    .getState()
    .createWorktree(
      target.projectId,
      target.worktreeKey,
      target.branchName,
      fromRef,
      preferredCommitBranch,
      fallbackBranches
    );
  if (!ensured?.worktreePath) {
    const createError = useGitStore.getState().lastError?.trim();
    const expectedBaseRef = normalizeBranchName(
      resolveStandaloneTargetBranchName(task, target) || getGitFlowBaseBranch()
    );
    const parsedMissingRef = createError ? parseMissingStartRefError(createError) : null;
    if (
      parsedMissingRef &&
      repoPath &&
      isManualStandaloneTask(task) &&
      parsedMissingRef.missingRef.toLowerCase() === expectedBaseRef.toLowerCase()
    ) {
      throw new MissingTaskBaseBranchError({
        kind: 'missing_base_branch',
        taskId: task.id,
        projectId: target.projectId,
        repoPath,
        targetBranchName: parsedMissingRef.targetBranchName,
        missingRef: parsedMissingRef.missingRef,
        message: tTask(
          'implement.errors.missingBaseBranchForWorktree',
          'Base branch {{baseBranch}} does not exist in this repository. Create it or update the task base branch.',
          { baseBranch: parsedMissingRef.missingRef }
        ),
      });
    }
    throw toServiceError(
      createError || tTask(
        'implement.errors.worktreeCreateFailed',
        'Failed to create or reuse worktree for branch {{branchName}}',
        { branchName: target.branchName }
      )
    );
  }

  onGitEnsureResult?.('createdByThisCall' in ensured ? Boolean(ensured.createdByThisCall) : ensured.status === 'created');
  return ensured.worktreePath;
};

const updateTaskRuntimeAfterCleanup = (
  state: Pick<
    TaskStore,
    | 'branchWorktrees'
    | 'activeBranchName'
    | 'activeRepositoryPath'
    | 'activeWorkspacePathOverridesByProjectId'
  >,
  task: CatalogedImplementTask,
  removedWorktreeKeys: string[]
) => {
  const removedKeySet = new Set(removedWorktreeKeys);
  const removedPaths = new Set(
    removedWorktreeKeys
      .map((key) => state.branchWorktrees[key])
      .filter((value): value is string => Boolean(value))
  );

  return {
    branchWorktrees: Object.fromEntries(
      Object.entries(state.branchWorktrees).filter(([key]) => !removedKeySet.has(key))
    ),
    activeBranchName:
      state.activeBranchName === task.assigned_branch ? null : state.activeBranchName,
    activeRepositoryPath:
      state.activeRepositoryPath && removedPaths.has(state.activeRepositoryPath)
        ? null
        : state.activeRepositoryPath,
    activeWorkspacePathOverridesByProjectId: {},
  };
};

const buildStandalonePublicationMap = async (
  tasks: CatalogedImplementTask[]
): Promise<Record<string, boolean>> => {
  const standaloneTasks = tasks.filter((task) => isManualStandaloneTask(task));
  const entries = await Promise.all(
    standaloneTasks.map(async (task) => [task.id, await hasPublishedStandaloneBranch(task)] as const)
  );
  return Object.fromEntries(entries);
};

export const getTaskLifecycleCapabilities = (
  task: CatalogedImplementTask,
  published = false
): TaskLifecycleCapabilities => {
  if (isPlanFinalizationRuntimeTask(task) || task.task_source === 'agsdl') {
    return {
      isPublished: false,
      canRename: false,
      canDelete: false,
      canArchive: false,
      canRestore: false,
      canReopen: false,
      deleteBlockReason: null,
    };
  }

  if (isManualStandaloneTask(task)) {
    const archived = isTaskArchived(task);
    return {
      isPublished: published,
      canRename: true,
      canDelete: !published,
      canArchive: !task.draft && !archived,
      canRestore: archived,
      canReopen: !archived && task.status === 'Completed',
      deleteBlockReason: published
        ? tTask(
          'implement.actions.deleteBlockedPublished',
          'This feature branch has already been pushed. Archive it instead.'
        )
        : null,
    };
  }

  return {
    isPublished: false,
    canRename: true,
    canDelete: false,
    canArchive: false,
    canRestore: false,
    canReopen:
      task.task_source === 'architect' &&
      !isTaskArchived(task) &&
      task.status === 'Completed' &&
      (task.plan_status === 'validated' || task.plan_status === 'in_progress'),
    deleteBlockReason: null,
  };
};

const ALLOWED_STATUS_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  Pending: ['InProgress', 'Failed'],
  InProgress: ['AwaitingResponse', 'InReview', 'Completed', 'Failed'],
  AwaitingResponse: ['InProgress', 'InReview', 'Completed', 'Failed'],
  InReview: ['InProgress', 'AwaitingResponse', 'Completed', 'Failed'],
  Completed: ['Pending'],
  Failed: ['Pending', 'InProgress'],
  // `Blocked` is also used by the merge workflow for local Git blockers.
  // Dependency blockers are protected separately with `task.is_blocked`.
  Blocked: ['Pending', 'InProgress', 'AwaitingResponse', 'Completed', 'Failed'],
};

const canTransitionTaskStatus = (from: TaskStatus, to: TaskStatus): boolean => {
  return ALLOWED_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
};

const DEPENDENCY_BLOCKED_TARGET_STATUSES = new Set<TaskStatus>([
  'InProgress',
  'AwaitingResponse',
  'InReview',
  'Completed',
]);

const taskMatchesAnyProjectId = (
  task: CatalogedImplementTask,
  projectIds: string[]
): boolean => projectIds.some((projectId) => taskMatchesProjectId(task, projectId));

const assertStandaloneTaskKindCreatableForProjects = (
  taskKind: StandaloneTaskKind,
  projectIds: string[],
): void => {
  const appState = useAppStore.getState();
  const projects = projectIds.map((projectId) => appState.getProjectById(projectId));
  for (const project of projects) {
    const resolution = resolveProjectExecutionMode({ project });
    if (resolution.mode !== 'git' && resolution.mode !== 'direct') {
      throw new Error(formatProjectExecutionError(resolution));
    }
  }

  const unavailableProject = projects.find((project) => {
    if (!project) return false;
    return resolveProjectExecutionMode({ project }).mode === 'git' &&
      !isStandaloneTaskKindCreatable(taskKind, project.gitFlowSettings);
  });

  if (!unavailableProject) return;

  throw new Error(tTask(
    'implement.taskKindUnavailableForProject',
    'This task type is not available for the selected project workflow.',
    { projectName: unavailableProject.name },
  ));
};

const getIncompletePlanFinalizationTasks = (
  finalizationTask: CatalogedImplementTask,
  tasks: CatalogedImplementTask[]
): CatalogedImplementTask[] => {
  if (!isPlanFinalizationTask(finalizationTask)) {
    return [];
  }

  return tasks.filter(
    (task) =>
      task.plan_id === finalizationTask.plan_id &&
      task.task_source === 'architect' &&
      !task.archived_at &&
      task.status !== 'Completed'
  );
};

const formatPlanFinalizationBlockerReason = (
  blockers: CatalogedImplementTask[]
): string => {
  const names = blockers.slice(0, 3).map((task) => task.title);
  const remainingCount = blockers.length - names.length;
  return remainingCount > 0
    ? `${names.join(', ')} and ${remainingCount} more`
    : names.join(', ') || 'unfinished tasks';
};

const createPlanFinalizationBlockedError = (
  blockers: CatalogedImplementTask[]
) =>
  toServiceError(
    tTask(
      'implement.errors.planFinalizationBlockedByTasks',
      'Plan finalization is blocked by unfinished Architect tasks: {{reason}}',
      { reason: formatPlanFinalizationBlockerReason(blockers) }
    )
  );

const MISSING_START_REF_ERROR_PATTERN =
  /^Cannot create branch '([^']+)' from reference '([^']+)'$/i;

class MissingTaskBaseBranchError extends Error {
  issue: TaskMissingBaseBranchIssue;

  constructor(issue: TaskMissingBaseBranchIssue) {
    super(issue.message);
    this.name = 'MissingTaskBaseBranchError';
    this.issue = issue;
  }
}

const parseMissingStartRefError = (
  message: string
): { targetBranchName: string; missingRef: string } | null => {
  const match = message.trim().match(MISSING_START_REF_ERROR_PATTERN);
  if (!match) {
    return null;
  }

  return {
    targetBranchName: match[1] || '',
    missingRef: match[2] || '',
  };
};

let appSyncScope: ReturnType<typeof createLifecycleScope> | null = null;
let appSyncRetirement: Promise<void> = Promise.resolve();
const appSyncCleanupFailures: unknown[] = [];
const stopAppSync = () => {
  const retired = appSyncScope;
  appSyncScope = null;
  appSyncUnsubscribe = null;
  if (retired) {
    try { retired.stop(); } catch (error) { appSyncCleanupFailures.push(error); }
    finally { appSyncRetirement = Promise.all([appSyncRetirement, retired.drain()]).then(() => undefined); }
  }
};

const ensureAppSync = (lifecycle?: LifecycleContext): (() => void) => {
  lifecycle?.assertActive();
  if (appSyncUnsubscribe) {
    const existing = appSyncScope;
    return () => { if (appSyncScope === existing) stopAppSync(); };
  }
  const scope = createLifecycleScope();
  appSyncScope = scope;
  const stop = () => { if (appSyncScope === scope) stopAppSync(); };
  lifecycle?.signal.addEventListener('abort', stop, { once: true });
  scope.own(() => lifecycle?.signal.removeEventListener('abort', stop));

  let stopWorkflowMonitor: (() => void) | undefined;
  const syncWorkflowMonitor = () => {
    stopWorkflowMonitor?.();
    stopWorkflowMonitor = undefined;
    if (!isOperateWorkspace(useAppStore.getState().mode)) return;
    const observe = createLifecycleScope();
    observe.own(startWorkflowTaskMonitor({
      enabled: () => tauriIpc.isTauriAvailable() && getServiceRuntimeCapabilities().implementExecution,
      refresh: () => scope.track(useTaskStore.getState().refreshWorkflowTasks(observe)),
      schedule: callback => { const timer = setTimeout(callback, 3000); return () => clearTimeout(timer); },
      immediate: true,
    }));
    stopWorkflowMonitor = () => observe.stop();
  };
  scope.own(() => stopWorkflowMonitor?.());

  appSyncUnsubscribe = useAppStore.subscribe((nextState, previousState) => {
    if (!scope.isActive()) return;
    if (nextState.mode !== previousState.mode) syncWorkflowMonitor();
    const strategyChanged =
      nextState.activeArchitectPlanId !== previousState.activeArchitectPlanId ||
      nextState.planNodes !== previousState.planNodes ||
      nextState.predictedBranches !== previousState.predictedBranches;

    if (strategyChanged) {
      // Restoring or changing Architect's plan can publish strategy state without a task action.
      void scope.track(useTaskStore.getState().refreshFromPlan({ lifecycle: scope, observeOnly: true })).catch(() => undefined);
      return;
    }

    if (nextState.selectedProjectId !== previousState.selectedProjectId) {
      const scopedProjectIds = getScopedProjectIds(
        {
          standaloneProjects: nextState.standaloneProjects,
          projectGroups: nextState.projectGroups,
        },
        nextState.selectedGroupId,
        nextState.selectedProjectId
      );
      const selectedTaskId = nextState.selectedTaskId;
      if (selectedTaskId) {
        const selectedTask = useTaskStore.getState().getTaskById(selectedTaskId);
        if (
          scopedProjectIds.length > 0 &&
          (!selectedTask || !taskMatchesAnyProjectId(selectedTask, scopedProjectIds))
        ) {
          useAppStore.getState().setSelectedTask(null);
          useTaskStore.setState({
            activeBranchName: null,
            activeRepositoryPath: nextState.selectedProjectId
              ? nextState.getProjectById(nextState.selectedProjectId)?.path ?? null
              : null,
            activeWorkspacePathOverridesByProjectId: {},
          });
        } else if (!nextState.selectedProjectId) {
          useTaskStore.setState({
            activeBranchName: null,
            activeRepositoryPath: useTaskStore.getState().activeRepositoryPath,
            activeWorkspacePathOverridesByProjectId: {},
          });
        }
      } else {
        useTaskStore.setState({
          activeBranchName: null,
          activeRepositoryPath: nextState.selectedProjectId
            ? nextState.getProjectById(nextState.selectedProjectId)?.path ?? null
            : null,
          activeWorkspacePathOverridesByProjectId: {},
        });
      }
    }

    if (nextState.selectedTaskId !== previousState.selectedTaskId && nextState.selectedTaskId &&
      !isWorkflowAgentTask(useTaskStore.getState().getTaskById(nextState.selectedTaskId))) {
      void scope.track(useTaskStore.getState().activateTask(nextState.selectedTaskId, scope)).catch(() => undefined);
    }
  });
  scope.own(appSyncUnsubscribe);
  syncWorkflowMonitor();
  return stop;
};

const syncWorkspaceRoot = async (_path: string | null): Promise<void> => {
  // Runtime workspace is resolved per conversation/tool request.
};

const updateStandaloneTaskStatuses = (
  tasks: CatalogedImplementTask[],
  taskId: string,
  status: TaskStatus
): CatalogedImplementTask[] => {
  const standaloneTasks = tasks
    .filter((task) => task.task_source === 'standalone')
    .map((task) => (task.id === taskId ? { ...task, status } : task));
  const recomputedStandalone = deriveFallbackImplementTasks(standaloneTasks);
  const standaloneById = new Map(recomputedStandalone.map((task) => [task.id, task]));

  return tasks.map((task) => {
    if (task.task_source !== 'standalone') {
      return task;
    }
    return standaloneById.get(task.id) || task;
  });
};

const applyTaskStatusLocally = (
  tasks: CatalogedImplementTask[],
  task: CatalogedImplementTask,
  status: TaskStatus
): CatalogedImplementTask[] => {
  if (task.task_source === 'standalone') {
    return updateStandaloneTaskStatuses(tasks, task.id, status);
  }

  return tasks.map((candidate) =>
    candidate.id === task.id
      ? {
          ...candidate,
          status,
        }
      : candidate
  );
};

const applyPredictedBranchLifecycle = (
  tasks: CatalogedImplementTask[],
  predictedBranches: ReturnType<typeof useAppStore.getState>['predictedBranches'],
  taskId: string,
  nextStatus: TaskStatus
) => {
  return projectTaskBranchStatus(tasks, predictedBranches, taskId, nextStatus,
    (task) => getExecutionTargets(retargetTaskForCurrentAppScope(task)));
};

type TaskOperationKind = 'start' | 'revert' | 'commands' | 'archive' | 'cleanup' | 'restore' | 'delete' | 'merge';

interface PreparedTaskExecutionTarget extends TaskExecutionTarget {
  projectName: string;
  repoPath: string;
  worktreePath: string;
}

interface OptimisticTaskStatusSnapshot {
  task: CatalogedImplementTask;
  optimisticStatus: TaskStatus;
  previousPredictedBranches: ReturnType<typeof useAppStore.getState>['predictedBranches'] | null;
  optimisticPredictedBranches: ReturnType<typeof useAppStore.getState>['predictedBranches'] | null;
  mutationIdentity: string;
  mutationGeneration: number;
}

const getTaskStatusMutationIdentity = (
  task: Pick<
    CatalogedImplementTask,
    | 'id'
    | 'node_id'
    | 'task_source'
    | 'plan_id'
    | 'plan_storage_branch'
    | 'plan_target_branch'
  >,
): string => {
  const taskIdentity = getTaskBusinessId(task);
  if (task.task_source !== 'architect' || !task.plan_id) {
    return `${task.task_source}:${taskIdentity}`;
  }

  return `${task.task_source}:${toPlanLocatorKey({
    branchName: getTaskPlanStorageBranch(task),
    planId: task.plan_id,
  })}:${taskIdentity}`;
};

const projectCommandComposition = createProjectCommandComposition({
  terminal: () => useTerminalStore.getState(),
  subscribeTerminal: (changed) => useTerminalStore.subscribe(changed),
  projectLabel: (id) => useAppStore.getState().getProjectById(id)?.mountName,
});
const { runWorktreeSetupCommand } = projectCommandComposition;

const ensureTaskExecutionTargetsReady = async (
  task: CatalogedImplementTask,
  branchWorktrees: Record<string, string>,
  commandRegistryOverride?: Awaited<ReturnType<typeof loadTaskProjectCommandRegistry>>,
  options?: { onWorkspacesPrepared?: () => void; skipIntegratedTargets?: Set<string>; beforeEffect?: () => Promise<void>; preserveTaskScope?: boolean; signal?: AbortSignal },
): Promise<{
  createdWorktrees: Record<string, string>;
  preparedTargets: PreparedTaskExecutionTarget[];
}> => {
  const appState = useAppStore.getState();
  const executionTask = options?.preserveTaskScope ? task : retargetTaskForCurrentAppScope(task);
  return prepareTaskWorkspaces({
    task: executionTask, branchWorktrees, commands: commandRegistryOverride, ...options,
    strictSetup: Boolean(options?.beforeEffect),
  }, {
    targets: currentTask => getExecutionTargets(currentTask).map(target =>
      options?.preserveTaskScope ? { ...target } : target),
    assertRunnable: assertExecutionTargetRunnable,
    loadCommands: ids => loadTaskProjectCommandRegistry(ids,
      options?.beforeEffect ? configurationGetLoadedSnapshot : undefined),
    setupCommand: (registry, repoPath) => getTaskProjectCommand(registry, repoPath)?.worktreeSetupCommand || '',
    isDirect: isDirectEditTarget,
    isGit: isGitExecutionTarget,
    project: (id) => appState.getProjectById(id) ?? null,
    ensureWorkspace: (currentTask, target, cache, onCreated) =>
      ensureTargetWorktreePath(currentTask, target, cache, onCreated, options?.beforeEffect),
    removeWorkspace: async (target) => {
      await options?.beforeEffect?.();
      await tauriIpc.gitWorktreeRemove({ repoPath: target.repoPath, taskId: target.worktreeKey, force: false, branchName: target.branchName,
        ...(options?.beforeEffect ? { pilotOnly: true } : {}) });
    },
    runSetup: async (currentTask, target, command) => {
      await options?.beforeEffect?.();
      return runWorktreeSetupCommand({
      taskId: currentTask.id, taskTitle: currentTask.title, projectId: target.projectId,
      projectName: target.projectName, repoPath: target.repoPath, worktreePath: target.worktreePath, command,
      ...(options?.beforeEffect ? { beforeEffect: options.beforeEffect, signal: options.signal, expectedBranch: target.branchName } : {}),
      });
    },
    setupFailed: (target, error) => notify.warning(
      tTask('implement.worktreeSetupFailed', 'Worktree setup failed for {{project}}.', { project: target.projectName }),
      { description: error ? toServiceError(error).message : tTask(
        'implement.worktreeSetupFailedDescription', 'Macro will continue. The setup terminal was opened for review.',
      ) },
    ),
    rollbackFailed: (task, target, error) => devLogger.warn('[tasks] Could not roll back a worktree after task preparation failed.', {
      taskId: task.id, projectId: target.projectId, error: toServiceError(error).message,
    }),
    unresolvedProject: (task) => toServiceError(tTask(
      'implement.errors.cannotResolveTaskProject', 'Cannot resolve project for task {{taskId}}', { taskId: task.id },
    )),
  });
};

const shouldApplyOptimisticTaskStatus = (
  task: CatalogedImplementTask,
  nextStatus: TaskStatus
): boolean => {
  if (nextStatus !== 'AwaitingResponse') {
    return false;
  }

  if (task.task_source !== 'standalone') {
    return true;
  }

  return tauriIpc.isTauriAvailable();
};

interface TaskStore {
  tasks: CatalogedImplementTask[];
  planSummaries: ImplementTaskPlanSummary[];
  hasStandaloneTasks: boolean;
  publishedStandaloneTasks: Record<string, boolean>;
  isLoading: boolean;
  lastSuccessfulCatalogLoad: SuccessfulTaskCatalogLoad | null;
  mergeWorkflowRuntimeByTaskId: Record<string, MergeWorkflowRuntimeState>;
  planFinalizationRuntimeByPlanId: Record<string, PlanFinalizationRuntimeState>;
  archivedTaskCleanupByTaskId: Record<string, ArchivedTaskCleanupSaga>;
  lastError: string | null;
  missingBaseBranchIssue: TaskMissingBaseBranchIssue | null;
  source: TaskSource;
  branchWorktrees: Record<string, string>;
  activeBranchName: string | null;
  activeRepositoryPath: string | null;
  activeWorkspacePathOverridesByProjectId: Record<string, string>;
  taskCommandRuns: Record<string, TaskCommandRunState>;
  reserveManualFeatureCreation: (operationId: string) => boolean;
  releaseManualFeatureCreation: (operationId: string) => void;
  reservePlanWorktreeMutation: (planId: string) => boolean;
  releasePlanWorktreeMutation: (planId: string) => void;
  setTasks: (tasks: CatalogedImplementTask[]) => void;
  initialize: (lifecycle?: LifecycleContext) => Promise<void>;
  initializeCritical: (lifecycle?: LifecycleContext) => Promise<void>;
  resumeAfterInitialize: (lifecycle?: LifecycleContext) => Promise<void>;
  startAppSync: (lifecycle?: LifecycleContext) => () => void;
  stopAppSync: () => void;
  drainAppSync: () => Promise<void>;
  refreshFromPlan: (options?: {
    lifecycle?: LifecycleContext;
    restoreSelection?: boolean;
    activateSelectedTask?: boolean;
    creatingTaskId?: string;
    observeOnly?: boolean;
  }) => Promise<void>;
  activateTask: (taskId: string, lifecycle?: LifecycleContext) => Promise<void>;
  refreshWorkflowTasks: (lifecycle?: LifecycleContext) => Promise<void>;
  createManualFeatureDraft: (params: {
    taskId: string;
    conversationId: string;
    groupId?: string | null;
    projectIds: string[];
    contextProjectIds?: string[];
    baseBranch?: string | null;
    title?: string | null;
    description?: string | null;
    taskKind: import('../types').StandaloneTaskKind;
    existingBranchName?: string | null;
    baseCommitHash?: string | null;
    taskLifecycleLeaseId?: string | null;
  }) => Promise<void>;
  finalizeManualFeatureDraft: (params: {
    taskId: string;
    conversationId?: string | null;
    title: string;
    description: string;
    featureSlug: string;
    taskKind: import('../types').StandaloneTaskKind;
  }) => Promise<void>;
  revertManualFeatureToDraft: (params: {
    taskId: string;
    conversationId?: string | null;
    title?: string | null;
    description?: string | null;
  }) => Promise<void>;
  deleteManualFeatureDraft: (taskId: string, taskLifecycleLeaseId?: string | null) => Promise<void>;
  createMissingBaseBranch: (issue: TaskMissingBaseBranchIssue) => Promise<void>;
  clearMissingBaseBranchIssue: () => void;
  renameTask: (taskId: string, title: string, options?: TaskPilotMutationOptions) => Promise<void>;
  archiveTask: (taskId: string, options?: { reason?: string | null; mergedAt?: string | null } & TaskPilotMutationOptions) => Promise<void>;
  cleanupArchivedTask: (taskId: string) => Promise<ArchivedTaskCleanupSaga | null>;
  restoreTask: (taskId: string) => Promise<void>;
  deleteTask: (taskId: string, options?: TaskPilotMutationOptions) => Promise<void>;
  reopenTask: (taskId: string) => Promise<void>;
  startTask: (
    taskId: string,
    options?: {
      onWorkspacesPrepared?: () => void;
      pilotActionToken?: symbol;
      beforeEffect?: () => Promise<void>;
    },
  ) => Promise<void>;
  promoteTaskContextProjects: (
    taskId: string,
    projectIds: string[],
    options?: { triggerTool?: string | null }
  ) => Promise<{ task: CatalogedImplementTask; promotedProjectIds: string[] } | null>;
  startReview: (taskId: string) => Promise<void>;
  requestTaskChanges: (taskId: string) => Promise<void>;
  runTaskCommands: (taskId: string, options?: TaskPilotMutationOptions) => Promise<TaskCommandRunResult | null>;
  cancelTaskCommands: (taskId: string) => Promise<void>;
  handleTaskCommandTerminalClosed: (tabId: string) => void;
  loadMergeWorkflowReview: (taskId: string, options?: { force?: boolean }) => Promise<MergeWorkflowRuntimeState | null>;
  runMergeWorkflow: (taskId: string, options?: CompleteTaskOptions) => Promise<void>;
  resolveMergeWorkflowAutomatically: (
    taskId: string,
    options?: {
      internalAgentProfile?: InternalAgentProfile | null;
      blockerResolutionAction?: MergeWorkflowBlockerResolutionAction;
      repositoryId?: string | null;
    }
  ) => Promise<MergeWorkflowAutomaticResolutionResult>;
  startMergeWorkflowManualResolution: (
    taskId: string,
    repositoryId: string
  ) => Promise<MergeWorkflowManualResolutionStartResult | null>;
  completeMergeWorkflowManualResolution: (
    taskId: string,
    repositoryId: string
  ) => Promise<string | null>;
  abortMergeWorkflowManualResolution: (
    taskId: string,
    repositoryId: string
  ) => Promise<void>;
  finishTask: (taskId: string, options?: CompleteTaskOptions) => Promise<void>;
  completeTask: (taskId: string, options?: CompleteTaskOptions) => Promise<void>;
  loadPlanFinalizationReview: (planId: string, options?: { force?: boolean }) => Promise<PlanFinalizationRuntimeState | null>;
  finalizePlan: (planId: string) => Promise<void>;
  archivePlanFromTask: (planId: string) => Promise<void>;
  resolvePlanFinalizationAutomatically: (
    planId: string,
    options?: {
      internalAgentProfile?: InternalAgentProfile | null;
      blockerResolutionAction?: MergeWorkflowBlockerResolutionAction;
      repositoryId?: string | null;
    }
  ) => Promise<MergeWorkflowAutomaticResolutionResult>;
  markTaskAwaitingResponse: (
    taskId: string,
    options?: {
      pilotActionToken?: symbol;
      beforeEffect?: () => Promise<void>;
    },
  ) => Promise<void>;
  markTaskFailed: (
    taskId: string,
    options?: {
      pilotActionToken?: symbol;
      beforeEffect?: () => Promise<void>;
    },
  ) => Promise<void>;
  retryTask: (
    taskId: string,
    options?: {
      pilotActionToken?: symbol;
      beforeEffect?: () => Promise<void>;
    },
  ) => Promise<void>;
  setTaskStatus: (
    taskId: string,
    status: TaskStatus,
    options?: {
      pilotActionToken?: symbol;
      beforeEffect?: () => Promise<void>;
    },
  ) => Promise<void>;
  clearPlanRuntimeState: (params: ClearPlanRuntimeStateParams) => void;
  getMergeWorkflowRuntime: (taskId: string) => MergeWorkflowRuntimeState | null;
  getPlanFinalizationRuntime: (planId: string) => PlanFinalizationRuntimeState | null;
  getTaskById: (taskId: string) => CatalogedImplementTask | undefined;
}

const persistTaskStatusToArchitectPlan = async (
  task: CatalogedImplementTask,
  status: TaskStatus,
  setError: (message: string | null) => void,
  refreshCatalog = true,
  beforeEffect?: () => Promise<void>,
): Promise<boolean> => {
  try {
    if (task.task_source !== 'architect' || !task.plan_id) {
      return false;
    }

    const targetBranch = getTaskPlanStorageBranch(task);
    if (beforeEffect) await beforeEffect();
    const plan = await mutateArchitectPlanTaskStatus({
      branchName: targetBranch,
      planId: task.plan_id,
    }, (plan) => {
      if (plan.status === 'deleted') {
        throw new Error(tTask(
          'implement.errors.unknownTaskPlan',
          'Cannot update plan metadata for task {{taskId}}.',
          { taskId: task.id },
        ));
      }
      return deriveTaskPlanStatusUpdate(plan, task, status,
        (currentTask) => getExecutionTargets(retargetTaskForCurrentAppScope(currentTask)));
    });
    const appState = useAppStore.getState();
    if (appState.activeArchitectPlanId === plan.id) {
      appState.setPlanNodes(plan.nodes);
      appState.setPredictedBranches(plan.predictedBranches);
      if (appState.activePlanContext?.id === plan.id) {
        appState.setActivePlanContext({
          ...appState.activePlanContext,
          status: plan.status,
        });
      }
    }
    try {
      if (refreshCatalog) await useTaskStore.getState().refreshFromPlan();
    } catch (error) {
      const normalized = toServiceError(error);
      setError(normalized.message);
    }
    return true;
  } catch (error) {
    const normalized = toServiceError(error);
    setError(isPlanMetadataMissingError(error)
      ? tTask('implement.errors.unknownTaskPlan', 'Cannot update plan metadata for task {{taskId}}.', {
          taskId: task.id,
        })
      : normalized.message);
    return false;
  }
};

const syncManualFeatureTaskMetadata = async (
  task: CatalogedImplementTask | undefined,
  setError?: (message: string | null) => void,
  beforeEffect?: () => Promise<void>,
): Promise<void> => {
  if (!task || !isManualStandaloneTask(task)) {
    return;
  }
  try {
    await beforeEffect?.();
    await syncManualFeatureMetadataFromTask(task, beforeEffect);
  } catch (error) {
    const normalized = toServiceError(error);
    setError?.(normalized.message);
  }
};

const commitManualFeatureTaskMetadata = async (
  task: CatalogedImplementTask | undefined,
  message: string,
  setError?: (message: string | null) => void,
  beforeEffect?: () => Promise<void>,
): Promise<void> => {
  if (!task || !isManualStandaloneTask(task)) {
    return;
  }

  try {
    await beforeEffect?.();
    await commitManualFeatureMetadata(task, message, beforeEffect);
  } catch (error) {
    const normalized = toServiceError(error);
    setError?.(normalized.message);
  }
};

const commitArchitectPlanMetadataForTask = async (
  task: CatalogedImplementTask,
  message: string,
  setError?: (message: string | null) => void
): Promise<void> => {
  if (task.task_source !== 'architect' || !task.plan_id || !(task.plan_storage_branch || task.plan_target_branch)) {
    return;
  }

  try {
    await commitArchitectPlanMetadata({
      branchName: getTaskPlanStorageBranch(task),
      planId: task.plan_id,
      commitMessage: message,
    });
  } catch (error) {
    const normalized = toServiceError(error);
    setError?.(normalized.message);
    throw normalized;
  }
};

const syncIntegrationBranchIfConfigured = async (
  repoPath: string,
  branchName: string
): Promise<void> => {
  if (!tauriIpc.isTauriAvailable() || !shouldSyncTargetBranchBeforeFinish()) {
    return;
  }

  await tauriIpc.gitPull({
    repoPath,
    branch: branchName,
  });
};

const ensurePlanIntegrationWorktreePathForTarget = async (
  task: CatalogedImplementTask,
  target: MergeWorkflowExecutionTarget,
  planBranchName: string
): Promise<string | null> => {
  if (task.task_source !== 'architect') {
    return null;
  }

  const ensured = await ensurePlanIntegrationWorktree({
    tauri: tauriIpc,
    repositoryRootPath: target.repoPath,
    projectId: target.projectId,
    planBranchName,
    getProjectById: useAppStore.getState().getProjectById,
    getGitFlowBaseBranch,
    fromRef: target.targetBranchName,
  });

  return ensured.worktreePath;
};

type MergeWorkflowExecutionTarget = TaskExecutionTarget & {
  repoPath: string;
  worktreePath?: string;
};

const resolveMissingBaseBranchSourceRef = async (
  repoPath: string,
  missingRef: string
): Promise<string> => {
  const branches = await tauriIpc.gitBranchList(repoPath);
  const currentBranch = branches.current?.trim();
  if (currentBranch && currentBranch.length > 0 && currentBranch !== missingRef) {
    return currentBranch;
  }

  return 'HEAD';
};

export const useTaskStore = create<TaskStore>((set, get) => {
  const activeTaskOperations = new Map<string, TaskOperationKind>();
  const taskStatusMutationGenerations = new Map<string, number>();
  const activePlanWorktreeMutations = new Set<string>();
  let activeManualFeatureCreationId: string | null = null;
  // Catalog loads and task activation await metadata/filesystem work. Keep their
  // effects scoped to the latest request so a stale context cannot win a race.
  let refreshRequestId = 0;
  let workflowCatalogRead: ReturnType<typeof services.listTasks> | undefined;
  let workflowReadError: string | null = null;
  const catalogRefreshes = new Set<number>();
  let creationRefreshBarrier: Promise<void> | null = null;
  let taskActivationRequestId = 0;

  const getTaskCommandMutationBlockedMessage = (action: 'archive' | 'delete' | 'complete'): string =>
    tTask(
      'implement.taskCommandsActiveMutationBlocked',
      'Wait for the active task operation before {{action}} this task.',
      { action }
    );

  const isTaskCommandRunActive = (taskId: string): boolean =>
    Boolean(get().taskCommandRuns[taskId]) || activeTaskOperations.get(taskId) === 'commands';

  const isTaskConversationRuntimeActive = (taskId: string): boolean => {
    const task = get().getTaskById(taskId);
    const chatState = useChatStore.getState();
    const conversationIds = new Set<string>();
    if (task?.conversation_id) conversationIds.add(task.conversation_id);
    for (const conversation of chatState.conversations) {
      if (task && taskReferenceMatches(get().tasks, task, conversation.task_id)) conversationIds.add(conversation.id);
    }
    return [...conversationIds].some((conversationId) =>
      isConversationRuntimeActive(chatState.conversationRuntimeById[conversationId]),
    );
  };

  const isTaskRuntimeActive = (taskId: string): boolean =>
    isTaskCommandRunActive(taskId) || isTaskConversationRuntimeActive(taskId);

  const acquireTaskOperation = (taskId: string, operation: TaskOperationKind): boolean => {
    assertLegacyTaskOwnership(get().getTaskById(taskId), taskId);
    if (activeTaskOperations.has(taskId)) {
      return false;
    }

    activeTaskOperations.set(taskId, operation);
    return true;
  };

  const releaseTaskOperation = (taskId: string, operation: TaskOperationKind): void => {
    if (activeTaskOperations.get(taskId) === operation) {
      activeTaskOperations.delete(taskId);
    }
  };

  const createPilotTaskEffectGuard = (
    taskId: string,
    expectedTask: CatalogedImplementTask,
    options?: TaskPilotMutationOptions,
    expectedExecutionContext?: string,
  ): (() => Promise<void>) => {
    const pilotGuardEnabled = Boolean(options?.pilotActionToken);
    const expectedBusinessTaskId = getTaskBusinessId(expectedTask);
    const scope = (task: CatalogedImplementTask) => JSON.stringify({
      source: task.task_source, plan: task.plan_id, storage: task.plan_storage_branch,
      target: task.plan_target_branch, project: task.project_id, projects: task.project_ids,
      targets: task.execution_targets, conversation: task.conversation_id,
    });
    const expectedScope = scope(expectedTask);
    return async () => {
      assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
      await options?.beforeEffect?.();
      assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
      if (!pilotGuardEnabled) return;
      const currentTask = get().getTaskById(taskId);
      if (!currentTask || getTaskBusinessId(currentTask) !== expectedBusinessTaskId) {
        throw new Error('The Pilot task target changed before the effect was applied.');
      }
      if (scope(currentTask) !== expectedScope || (expectedExecutionContext && expectedExecutionContext !== JSON.stringify(getExecutionTargetsWithRepoPaths(currentTask)))) {
        throw new Error('The Pilot task execution target changed before the effect was applied.');
      }
    };
  };

  const authorizePilotEffect = async (
    taskId: string,
    options?: TaskPilotMutationOptions,
  ): Promise<void> => {
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    await options?.beforeEffect?.();
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
  };

  const beginTaskStatusMutation = (
    task: CatalogedImplementTask,
  ): { identity: string; generation: number } => {
    const identity = getTaskStatusMutationIdentity(task);
    const generation = (taskStatusMutationGenerations.get(identity) ?? 0) + 1;
    taskStatusMutationGenerations.set(identity, generation);
    return { identity, generation };
  };

  const isCurrentTaskStatusMutation = (
    snapshot: Pick<OptimisticTaskStatusSnapshot, 'mutationIdentity' | 'mutationGeneration'>,
  ): boolean => taskStatusMutationGenerations.get(snapshot.mutationIdentity) === snapshot.mutationGeneration;

  const taskCommands = projectCommandComposition.createTaskCommands({
    readRuns: () => get().taskCommandRuns,
    writeRun: (taskId, run) => set((state) => {
      const taskCommandRuns = { ...state.taskCommandRuns };
      if (run) taskCommandRuns[taskId] = run;
      else delete taskCommandRuns[taskId];
      return { taskCommandRuns };
    }),
    acquireOperation: (taskId) => acquireTaskOperation(taskId, 'commands'),
    releaseOperation: (taskId) => releaseTaskOperation(taskId, 'commands'),
    reportError: (error) => {
      if (error instanceof MissingTaskBaseBranchError) {
        set({ missingBaseBranchIssue: error.issue, lastError: error.issue.message });
      } else if (error instanceof MissingProjectCommandError) {
        set({ lastError: tTask(
          'implement.taskCommandMissingForProject',
          'Missing run command for {{project}}.',
          { project: error.projectName },
        ) });
      } else {
        set({ lastError: toServiceError(error).message });
      }
    },
  });

  const throwRemoteTaskActionUnavailable = (feature: string): never => {
    const serviceError = createRemoteUnsupportedInRemoteModeError(feature);
    const error = Object.assign(new Error(serviceError.message), serviceError);
    set({ lastError: error.message });
    throw error;
  };

  const assertTaskMutationRuntime = (feature: string): void => {
    if (!canUseTaskMutationRuntime()) {
      throwRemoteTaskActionUnavailable(feature);
    }
  };

  const assertImplementExecutionRuntime = (feature: string): void => {
    if (!canUseImplementExecutionRuntime()) {
      throwRemoteTaskActionUnavailable(feature);
    }
  };

  const syncRuntimePersistence = async (
    task: CatalogedImplementTask,
    runtime: MergeWorkflowRuntimeState | null
  ): Promise<PersistedMergeWorkflowSession | null> => {
    const previousSession = task.merge_workflow ?? null;
    const nextSession = runtime
      ? buildPersistedMergeWorkflowSessionForRuntime(runtime, previousSession)
      : null;

    await persistMergeWorkflowSessionForTask(task, nextSession);
    set((state) => {
      const nextRuntimeByTaskId = runtime
        ? updateMergeWorkflowRuntimeState(state.mergeWorkflowRuntimeByTaskId, task.id, runtime)
        : Object.fromEntries(
            Object.entries(state.mergeWorkflowRuntimeByTaskId).filter(
              ([taskId]) => taskId !== task.id
            )
          );
      const nextTaskStatus =
        nextSession?.taskStatus ??
        state.tasks.find((candidate) => candidate.id === task.id)?.status ??
        task.status;
      const nextTasks = syncTaskMergeWorkflowSession(
        applyTaskStatusLocallyById(state.tasks, task.id, nextTaskStatus),
        task.id,
        nextSession
      );

      return {
        tasks: nextTasks,
        mergeWorkflowRuntimeByTaskId: nextRuntimeByTaskId,
      };
    });

    return nextSession;
  };

  const startupWorkflow = createTaskStartupWorkflow({
    executionAvailable: canUseImplementExecutionRuntime,
    tasks: () => get().tasks,
    taskIdentity: getTaskStatusMutationIdentity,
    executionTargets: getExecutionTargets,
    isDirectTarget: (target) => isDirectEditTarget(target) || isRepositoryRootTarget(target),
    resolveRepository: resolveTaskRepositoryPath,
    planMutationActive: (id) => activePlanWorktreeMutations.has(id),
    acquireOperation: (id) => acquireTaskOperation(id, 'start'),
    releaseOperation: (id) => releaseTaskOperation(id, 'start'),
    withLifecycleLock: withTaskLifecycleLock,
    readDurableTasks: async () => (await services.listTasks({ persistedOnly: true })).tasks,
    reserveStandaloneStatus: (taskId, expectedStatus) => tauriIpc.workspaceUpdateStandaloneTaskStatus({
      taskId, status: 'InProgress', expectedStatus,
    }),
    restoreStandaloneStatus: async (taskId, status, revision) => {
      await tauriIpc.workspaceUpdateStandaloneTaskStatus({ taskId, status, expectedRevision: revision, expectedStatus: 'InProgress' });
    },
    persistArchitectAdmission: async (task, options) => {
      if (options?.pilotActionToken) {
        await get().setTaskStatus(task.id, 'InProgress', options);
        if (get().lastError) throw new Error(get().lastError!);
        return;
      }
      let error: string | null = null;
      if (!await persistTaskStatusToArchitectPlan(task, 'InProgress', (message) => { error = message; }, false)) {
        throw new Error(error || 'Unable to persist startup admission.');
      }
    },
    setStatus: (id, status, options) => get().setTaskStatus(id, status, options),
    refreshCatalog: (pilot) => get().refreshFromPlan(pilot ? { restoreSelection: false, activateSelectedTask: false } : undefined),
    syncStandaloneMetadata: (id, onError, options) => syncManualFeatureTaskMetadata(get().getTaskById(id),
      (message) => { if (message !== null) onError(message); }, options?.beforeEffect),
    prepare: (task, options) => ensureTaskExecutionTargetsReady(task, get().branchWorktrees, undefined, {
      ...options, preserveTaskScope: Boolean(options?.pilotActionToken),
    }),
    hasMergeReview: (id) => Boolean(get().mergeWorkflowRuntimeByTaskId[id]),
    openMergeReview: async (task, selection, isCurrent) => {
      const runtime = await get().loadMergeWorkflowReview(task.id, { force: task.status === 'Failed' });
      const { repoPath, branchName } = resolveMergeWorkflowActivationContext({
        task, runtime, preferredProjectId: selection.projectId, resolveRepoPath: resolveTaskRepositoryPath,
      });
      const context = buildMergeWorkflowWorkspaceContext(runtime, selection.projectId);
      if (!isCurrent()) return;
      set({
        activeBranchName: context.activeBranchName || branchName,
        activeRepositoryPath: context.activeRepositoryPath || repoPath,
        activeWorkspacePathOverridesByProjectId: context.activeWorkspacePathOverridesByProjectId,
        missingBaseBranchIssue: null, lastError: null,
      });
      await syncWorkspaceRoot(context.activeRepositoryPath || repoPath);
    },
    projection: {
      select: (taskId) => {
        const app = useAppStore.getState();
        if (app.selectedTaskId !== taskId) app.setSelectedTask(taskId);
        const requestId = ++taskActivationRequestId;
        const selection = useAppStore.getState();
        const key = `${selection.selectedGroupId ?? ''}::${selection.selectedProjectId ?? ''}`;
        return {
          projectId: selection.selectedProjectId,
          isCurrent: () => {
            const current = useAppStore.getState();
            return requestId === taskActivationRequestId && current.selectedTaskId === taskId &&
              `${current.selectedGroupId ?? ''}::${current.selectedProjectId ?? ''}` === key;
          },
        };
      },
      admitted: (task) => set((state) => ({ tasks: applyTaskStatusLocally(state.tasks, task, 'InProgress') })),
      prepared: (task, preparation, primaryPath, current) => set((state) => ({
        branchWorktrees: { ...state.branchWorktrees, ...preparation.createdWorktrees },
        ...(current ? {
          activeBranchName: task.assigned_branch, activeRepositoryPath: primaryPath,
          activeWorkspacePathOverridesByProjectId: {}, missingBaseBranchIssue: null, lastError: null,
        } : {}),
      })),
      activateWorkspace: syncWorkspaceRoot,
      failure: (error) => set(error instanceof MissingTaskBaseBranchError
        ? { missingBaseBranchIssue: error.issue, lastError: error.issue.message }
        : { lastError: toServiceError(error).message }),
      reviewFailure: (task, error) => {
        const kind = isPlanFinalizationRuntimeTask(task) ? 'plan_finalization' : 'task_completion';
        const failure = buildMergeWorkflowFailureState(error, { taskId: task.id, kind });
        set((state) => ({
          ...applyMergeWorkflowRuntimePatch(state, task.id, { taskId: task.id, kind, ...failure.runtimePatch }),
          lastError: failure.lastError,
        }));
      },
    },
    message: tTask,
    operationBlockedMessage: () => getTaskCommandMutationBlockedMessage('complete'),
    finalizationBlockedError: createPlanFinalizationBlockedError,
    unavailableMessage: getRemoteTaskActionUnavailableMessage,
  });

  const taskWorkflowPorts: TaskMergeWorkflowPorts = {
    translate: tTask,
    findTask: (id) => get().getTaskById(id),
    readRuntime: (id) => get().mergeWorkflowRuntimeByTaskId[id] ?? null,
    publishRuntime: (id, runtime) => set((state) => applyMergeWorkflowRuntimePatch(state, id, runtime)),
    persistRuntime: async (task, runtime) => { await syncRuntimePersistence(task, runtime); },
    reportError: (message) => set({ lastError: message }),
    findPlanSummary: (task) => findPlanSummaryForTask(get().planSummaries, task) ?? undefined,
    getExecutionTargets: (task) => getExecutionTargets(retargetTaskForCurrentAppScope(task)),
    getExecutionTargetsWithRepoPaths,
    assertExecutionTargetRunnable,
    isGitExecutionTarget,
    isDirectEditTarget,
    getTaskIntegrationBranch,
    getReviewTargetBranch: (task) => task.plan_target_branch || resolveStandaloneTargetBranchName(task, getPrimaryExecutionTarget(task)),
    ensureIntegrationWorktree: ensurePlanIntegrationWorktreePathForTarget,
    syncIntegrationBranch: syncIntegrationBranchIfConfigured,
    git: tauriIpc,
    loadPlanReview,
    isPlanMutationActive: (id) => activePlanWorktreeMutations.has(id),
    isTaskCommandRunActive,
    acquireOperation: (id) => acquireTaskOperation(id, 'merge'),
    releaseOperation: (id) => releaseTaskOperation(id, 'merge'),
    mutationBlockedMessage: () => getTaskCommandMutationBlockedMessage('complete'),
    validatePlanFinalization: (task) => {
      const blockers = getIncompletePlanFinalizationTasks(task, get().tasks);
      if (blockers.length > 0) {
        const error = createPlanFinalizationBlockedError(blockers);
        set({ lastError: error.message });
        throw error;
      }
    },
    createTaskTodosBlockedErrorFromPlan,
    createTaskArtifactsBlockedErrorFromPlan,
    assertTaskBranchExclusive: (task) => assertArchitectTaskBranchIsExclusive(task, get().tasks),
    prepareExecutionTargets: async (task, skipIntegratedTargets) => {
      try {
        const { createdWorktrees, preparedTargets } = await ensureTaskExecutionTargetsReady(
          task, get().branchWorktrees, undefined, { skipIntegratedTargets },
        );
        set((state) => ({ branchWorktrees: { ...state.branchWorktrees, ...createdWorktrees }, missingBaseBranchIssue: null }));
        return preparedTargets;
      } catch (error) {
        if (error instanceof MissingTaskBaseBranchError) {
          set({ missingBaseBranchIssue: error.issue, lastError: error.issue.message });
        }
        throw error;
      }
    },
    isMissingBaseBranchError: (error) => error instanceof MissingTaskBaseBranchError,
    completionMergePolicy: resolveProjectCompletionMergePolicy,
    serializeRepositoryOperation: serializeMergeWorkflowRepositoryOperation,
    loadPlanLifecycleSagas,
    resolveTargetBranch,
    finalizePlanIntoBaseBranch,
    refreshCatalog: () => get().refreshFromPlan(),
    clearPlanRuntime: (input) => get().clearPlanRuntimeState(input),
    applyTaskCleanup: async (task, removedWorktreeKeys) => {
      set((state) => updateTaskRuntimeAfterCleanup(state, task, removedWorktreeKeys));
      if (get().activeBranchName === null && get().activeRepositoryPath === null) await syncWorkspaceRoot(null);
    },
    syncManualFeatureTaskMetadata,
    commitManualFeatureTaskMetadata,
    deselectTaskIfSelected: (id) => {
      const app = useAppStore.getState();
      if (app.selectedTaskId === id) app.setSelectedTask(null);
    },
    getTaskPlanStorageBranch,
    getTaskBusinessId,
    mutateArchitectPlanTaskStatus,
    deriveCompletedPlanStatus: (plan, task) => deriveTaskPlanStatusUpdate(plan, task, 'Completed',
      (current) => getExecutionTargets(retargetTaskForCurrentAppScope(current))),
    publishCompletedPlan: (plan) => {
      const app = useAppStore.getState();
      if (app.activeArchitectPlanId === plan.id) {
        app.setPlanNodes(plan.nodes || []);
        app.setPredictedBranches(plan.predictedBranches || []);
      }
    },
    writeArchitectTaskExecution,
    commitArchitectPlanMetadataForTask,
    completeTask: async (task) => {
      // Plan completion was persisted atomically by archiveTaskMergeWorkflow.
      // Standalone completion must also survive a catalog/selection switch.
      if (task.task_source === 'standalone' && tauriIpc.isTauriAvailable()) {
        await tauriIpc.workspaceUpdateStandaloneTaskStatus({ taskId: task.id, status: 'Completed' });
        await get().refreshFromPlan();
      }
      set((state) => {
        const current = state.tasks.find((candidate) =>
          getTaskStatusMutationIdentity(candidate) === getTaskStatusMutationIdentity(task));
        return {
          // Recompute dependent standalone tasks even if catalog refresh is unavailable.
          tasks: current ? applyTaskStatusLocally(state.tasks, current, 'Completed') : state.tasks,
          lastError: null,
        };
      });
    },
  };
  const taskReviewWorkflow = createTaskReviewWorkflow(taskWorkflowPorts);
  const taskMergeWorkflow = createTaskMergeWorkflow(taskWorkflowPorts, taskReviewWorkflow);

return ({
  tasks: [],
  planSummaries: [],
  hasStandaloneTasks: false,
  publishedStandaloneTasks: {},
  isLoading: false,
  lastSuccessfulCatalogLoad: null,
  mergeWorkflowRuntimeByTaskId: {},
  planFinalizationRuntimeByPlanId: {},
  archivedTaskCleanupByTaskId: {},
  lastError: null,
  missingBaseBranchIssue: null,
  source: 'empty',
  branchWorktrees: {},
  activeBranchName: null,
  activeRepositoryPath: null,
  activeWorkspacePathOverridesByProjectId: {},
  taskCommandRuns: {},

  reserveManualFeatureCreation: (operationId) => {
    const safeOperationId = operationId.trim();
    if (!safeOperationId || activeManualFeatureCreationId) {
      return false;
    }
    activeManualFeatureCreationId = safeOperationId;
    return true;
  },

  releaseManualFeatureCreation: (operationId) => {
    if (activeManualFeatureCreationId === operationId.trim()) {
      activeManualFeatureCreationId = null;
    }
  },

  reservePlanWorktreeMutation: (planId) => {
    const safePlanId = planId.trim();
    if (!safePlanId || activePlanWorktreeMutations.has(safePlanId)) {
      return false;
    }

    const hasActiveTaskRuntime = get().tasks.some(
      (task) => task.plan_id === safePlanId && isTaskRuntimeActive(task.id)
    );
    const hasActivePlanFinalization = get().tasks.some(
      (task) => task.plan_id === safePlanId && activeTaskOperations.has(task.id)
    );
    if (hasActiveTaskRuntime || hasActivePlanFinalization) {
      return false;
    }

    activePlanWorktreeMutations.add(safePlanId);
    return true;
  },

  releasePlanWorktreeMutation: (planId) => {
    activePlanWorktreeMutations.delete(planId.trim());
  },

  setTasks: (tasks) => set({ tasks }),

  startAppSync: ensureAppSync,
  stopAppSync,
  drainAppSync: async () => {
    await appSyncRetirement;
    if (appSyncCleanupFailures.length) {
      throw new AggregateError(appSyncCleanupFailures.splice(0), 'Failed to stop Task subscriptions.');
    }
  },

  initializeCritical: async (lifecycle) => {
    lifecycle?.assertActive();
    if (!appSyncUnsubscribe) ensureAppSync(lifecycle);
    set({ isLoading: true, lastError: null });
    await get().refreshFromPlan({
      lifecycle,
      restoreSelection: false,
      activateSelectedTask: false,
      observeOnly: true,
    });
    lifecycle?.assertActive();
    set({ isLoading: false });
  },

  resumeAfterInitialize: async (lifecycle) => {
    lifecycle?.assertActive();
    try {
      await get().refreshFromPlan({
        lifecycle,
        observeOnly: true,
      });
      lifecycle?.assertActive();
    } catch (error) {
      lifecycle?.assertActive();
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
    }
  },

  initialize: async (lifecycle) => {
    lifecycle?.assertActive();
    await get().initializeCritical(lifecycle);
    lifecycle?.assertActive();
    await get().resumeAfterInitialize(lifecycle);
    lifecycle?.assertActive();
  },

  refreshFromPlan: async (options) => {
    const lifecycle = options?.lifecycle;
    lifecycle?.assertActive();
    // A normal refresh must not supersede the catalog publication needed by an active creation.
    if (creationRefreshBarrier) {
      await creationRefreshBarrier;
      lifecycle?.assertActive();
    }
    let releaseCreationRefresh: () => void = () => undefined;
    if (options?.creatingTaskId) {
      creationRefreshBarrier = new Promise<void>((resolve) => {
        releaseCreationRefresh = resolve;
      });
    }
    const requestId = ++refreshRequestId;
    catalogRefreshes.add(requestId);
    const appStateAtStart = useAppStore.getState();
    const selectionContextKey = `${appStateAtStart.selectedGroupId ?? ''}::${appStateAtStart.selectedProjectId ?? ''}`;
    const isCurrentRefresh = () => {
      const currentAppState = useAppStore.getState();
      return requestId === refreshRequestId &&
        `${currentAppState.selectedGroupId ?? ''}::${currentAppState.selectedProjectId ?? ''}` === selectionContextKey;
    };
    const restoreSelection = options?.restoreSelection !== false;
    const activateSelectedTask = !options?.observeOnly && options?.activateSelectedTask !== false;
    const creatingTaskId = options?.creatingTaskId;
    try {
      const previousTaskCount = get().tasks.length;
      const previousSource = get().source;
      const appStateBeforeRefresh = useAppStore.getState();
      const selectedTaskIdBeforeRefresh = appStateBeforeRefresh.selectedTaskId;
      const observeOnly = options?.observeOnly === true;
      if (!observeOnly) await resumePlanLifecycleSagas();
      lifecycle?.assertActive();
      if (workflowCatalogRead) {
        await workflowCatalogRead.catch(() => undefined);
        lifecycle?.assertActive();
      }
      if (!isCurrentRefresh()) return;
      let catalog = observeOnly ? await services.listTasks({ persistedOnly: true }) : await services.listTasks();
      lifecycle?.assertActive();
      if (!isCurrentRefresh()) return;
      // Recovery takes task leases. A creator holding one must not wait on another creator's lease.
      const pendingLinkedTaskDeletions = observeOnly || creatingTaskId
        ? []
        : (await loadLinkedTaskDeletionSagas()).filter(
          (pending) => pending.taskId !== activeManualFeatureCreationId,
        );
      lifecycle?.assertActive();
      if (!isCurrentRefresh()) return;
      let shouldReloadCatalogAfterLinkedTaskRecovery = false;
      for (const pending of pendingLinkedTaskDeletions) {
        lifecycle?.assertActive();
        // Drain each admitted saga whole, including the lease, cleanup and error journal.
        if (!isCurrentRefresh()) return;
        const catalogTask = resolveTaskReference(catalog.tasks, pending.taskId);
        const taskStillExists = Boolean(catalogTask);
        if (pending.phase === 'task_creating' || (pending.phase === 'prepared' && pending.creationCommitted)) {
          shouldReloadCatalogAfterLinkedTaskRecovery = true;
          await withTaskLifecycleLock(pending.taskId, async (taskLifecycleLeaseId) => {
            const current = (await loadLinkedTaskDeletionSagas()).find((candidate) =>
              candidate.taskId === pending.taskId &&
              getLinkedDeletionSagaGeneration({ ...candidate, ownerType: 'task', ownerId: candidate.taskId }) ===
                getLinkedDeletionSagaGeneration({ ...pending, ownerType: 'task', ownerId: pending.taskId }),
            );
            if (!current || (current.phase !== 'task_creating' &&
              !(current.phase === 'prepared' && current.creationCommitted))) return;
            let recoverySaga = current;
            try {
              const freshCatalog = await services.listTasks();
              const survivingTask = resolveTaskReference(freshCatalog.tasks, current.taskId);
              if (current.creationCommitted && survivingTask) {
                await removeLinkedTaskDeletionSaga(
                  current.taskId,
                  current.targetBranch,
                  getLinkedDeletionSagaGeneration({ ...current, ownerType: 'task', ownerId: current.taskId }),
                );
                return;
              }
              if (survivingTask && !survivingTask.draft) {
                await removeLinkedTaskDeletionSaga(
                  current.taskId,
                  current.targetBranch,
                  getLinkedDeletionSagaGeneration({ ...current, ownerType: 'task', ownerId: current.taskId }),
                );
                return;
              }
              const conversationId = current.conversationId ||
                (await findPersistedTaskConversationId(current.taskId)) || '';
              recoverySaga = {
                ...current,
                conversationId,
                interruptedCreation: true,
                phase: current.creationCommitted ? 'task_deleted' : 'task_deleting',
                updatedAt: new Date().toISOString(),
              };
              await upsertLinkedTaskDeletionSaga(recoverySaga);
              if (survivingTask) {
                if (isManualStandaloneTask(survivingTask)) {
                  await removeManualFeatureMetadata(survivingTask, true);
                }
                await deleteManualFeatureDraftDurably(current.taskId, taskLifecycleLeaseId);
              }
              recoverySaga = { ...recoverySaga, phase: 'task_deleted', updatedAt: new Date().toISOString() };
              await upsertLinkedTaskDeletionSaga(recoverySaga);
              const completed = conversationId
                ? await useChatStore.getState().completeLinkedTaskConversationDeletion(conversationId)
                : true;
              if (completed) {
                await removeLinkedTaskDeletionSaga(
                  current.taskId,
                  current.targetBranch,
                  getLinkedDeletionSagaGeneration({ ...recoverySaga, ownerType: 'task', ownerId: current.taskId }),
                );
              } else {
                await upsertLinkedTaskDeletionSaga({
                  ...recoverySaga,
                  lastError: useChatStore.getState().lastError ?? undefined,
                  updatedAt: new Date().toISOString(),
                });
              }
            } catch (error) {
              const cause = toServiceError(error).message;
              let message = `La création interrompue reste à nettoyer : ${cause}`;
              try {
                const stillPending = (await loadLinkedTaskDeletionSagas()).find((candidate) =>
                  candidate.taskId === current.taskId &&
                  getLinkedDeletionSagaGeneration({ ...candidate, ownerType: 'task', ownerId: candidate.taskId }) ===
                    getLinkedDeletionSagaGeneration({ ...current, ownerType: 'task', ownerId: current.taskId }),
                );
                if (stillPending) {
                  await upsertLinkedTaskDeletionSaga({
                    ...stillPending,
                    lastError: cause,
                    updatedAt: new Date().toISOString(),
                  });
                }
              } catch (journalError) {
                message += ` La mise à jour du journal a échoué : ${toServiceError(journalError).message}`;
              }
              if (lifecycle?.isActive() !== false) set({ lastError: message });
            }
          });
          continue;
        }
        if (pending.phase === 'draft_reverting' || pending.phase === 'draft_reverted') {
          shouldReloadCatalogAfterLinkedTaskRecovery = true;
          let recoverySaga = pending;
          await withTaskLifecycleLock(pending.taskId, async (taskLifecycleLeaseId) => {
            lifecycle?.assertActive();
            const currentPending = (await loadLinkedTaskDeletionSagas()).find(
              (candidate) =>
                candidate.taskId === pending.taskId &&
                candidate.targetBranch === pending.targetBranch &&
                getLinkedDeletionSagaGeneration({
                  ...candidate,
                  ownerType: 'task',
                  ownerId: candidate.taskId,
                }) ===
                  getLinkedDeletionSagaGeneration({
                    ...pending,
                    ownerType: 'task',
                    ownerId: pending.taskId,
                  }) &&
                (candidate.phase === 'draft_reverting' || candidate.phase === 'draft_reverted'),
            );
            lifecycle?.assertActive();
            if (!currentPending) return;
            recoverySaga = currentPending;
            try {
              if (!Array.isArray(currentPending.executionTargets)) {
                throw new Error(
                  "Le journal du retour en brouillon ne contient pas les checkpoints à nettoyer.",
                );
              }
              if (currentPending.phase === 'draft_reverting' && catalogTask && !catalogTask.draft) {
                await tauriIpc.workspaceRevertManualFeatureToDraft({
                  taskId: currentPending.taskId,
                  conversationId: currentPending.conversationId || null,
                  title: currentPending.revertTitle ?? null,
                  description: currentPending.revertDescription ?? null,
                  taskLifecycleLeaseId,
                });
              }
              recoverySaga = {
                ...currentPending,
                phase: 'draft_reverted',
                updatedAt: new Date().toISOString(),
                lastError: undefined,
              };
              await upsertLinkedTaskDeletionSaga(recoverySaga);
              recoverySaga = await resumeLinkedTaskGitCleanup(recoverySaga);
              await removeLinkedTaskDeletionSaga(
                currentPending.taskId,
                currentPending.targetBranch,
                getLinkedDeletionSagaGeneration({
                  ...recoverySaga,
                  ownerType: 'task',
                  ownerId: currentPending.taskId,
                }),
              );
            } catch (error) {
              const message = toServiceError(error).message;
              await upsertLinkedTaskDeletionSaga({
                ...recoverySaga,
                updatedAt: new Date().toISOString(),
                lastError: message,
              });
              if (lifecycle?.isActive() !== false) set({
                lastError: `Le retour en brouillon reste en attente et sera repris automatiquement : ${message}`,
              });
            }
          });
          continue;
        }
        if (pending.phase === 'task_deleting' && !Array.isArray(pending.executionTargets)) {
          shouldReloadCatalogAfterLinkedTaskRecovery = true;
          const message =
            "Le journal de suppression de cette tâche est trop ancien pour vérifier ses ressources Git. La suppression reste bloquée jusqu'à sa réparation.";
          await upsertLinkedTaskDeletionSaga({
            ...pending,
            updatedAt: new Date().toISOString(),
            lastError: message,
          });
          if (lifecycle?.isActive() !== false) set({ lastError: message });
          continue;
        }
        if (pending.phase === 'prepared' && taskStillExists) {
          continue;
        }
        let deletionSaga = pending;
        if (pending.phase === 'task_deleting') {
          shouldReloadCatalogAfterLinkedTaskRecovery = true;
          let deletionRecoveryFailed = false;
          let deletionRecoverySkipped = false;
          await withTaskLifecycleLock(pending.taskId, async (taskLifecycleLeaseId) => {
            lifecycle?.assertActive();
            try {
              const currentPending = (await loadLinkedTaskDeletionSagas()).find((candidate) =>
                candidate.taskId === pending.taskId &&
                candidate.targetBranch === pending.targetBranch &&
                getLinkedDeletionSagaGeneration({ ...candidate, ownerType: 'task', ownerId: candidate.taskId }) ===
                  getLinkedDeletionSagaGeneration({ ...pending, ownerType: 'task', ownerId: pending.taskId }),
              );
              if (!currentPending || currentPending.phase !== 'task_deleting') {
                deletionRecoverySkipped = true;
                return;
              }
              deletionSaga = currentPending;
              const freshCatalog = await services.listTasks();
              const currentTask = resolveTaskReference(freshCatalog.tasks, pending.taskId);
              const taskStillExistsUnderLease = Boolean(currentTask);
              if (deletionSaga.draft && currentTask && !currentTask.draft) {
                await removeLinkedTaskDeletionSaga(
                  deletionSaga.taskId,
                  deletionSaga.targetBranch,
                  getLinkedDeletionSagaGeneration({ ...deletionSaga, ownerType: 'task', ownerId: deletionSaga.taskId }),
                );
                deletionRecoverySkipped = true;
                return;
              }
              deletionSaga = await transferArchivedCleanupToLinkedDeletion(deletionSaga);
              if (taskStillExistsUnderLease) {
                if (deletionSaga.draft) {
                  if (currentTask?.draft && isManualStandaloneTask(currentTask)) {
                    if (deletionSaga.interruptedCreation) {
                      await removeManualFeatureMetadata(currentTask, true);
                    } else {
                      await removeManualFeatureMetadata(currentTask, true, false);
                    }
                  }
                  await deleteManualFeatureDraftDurably(
                    deletionSaga.taskId,
                    taskLifecycleLeaseId,
                  );
                } else {
                  await tauriIpc.workspaceDeleteManualFeature({
                    taskId: deletionSaga.taskId,
                    taskLifecycleLeaseId,
                  });
                }
              }
              deletionSaga = await transferArchivedCleanupToLinkedDeletion(deletionSaga);
              deletionSaga = await resumeLinkedTaskGitCleanup(deletionSaga);
            } catch (error) {
              const message = toServiceError(error).message;
              await upsertLinkedTaskDeletionSaga({
                ...deletionSaga,
                updatedAt: new Date().toISOString(),
                lastError: message,
              });
              if (lifecycle?.isActive() !== false) set({
                lastError: `La suppression de la tâche reste en attente et sera reprise automatiquement : ${message}`,
              });
              deletionRecoveryFailed = true;
            }
          });
          if (deletionRecoveryFailed || deletionRecoverySkipped) continue;
        }
        const taskDeletedSaga: LinkedTaskDeletionSaga = {
          ...deletionSaga,
          phase: 'task_deleted',
          updatedAt: new Date().toISOString(),
        };
        await upsertLinkedTaskDeletionSaga(taskDeletedSaga);
        const completed = deletionSaga.conversationId
          ? await useChatStore
              .getState()
              .completeLinkedTaskConversationDeletion(deletionSaga.conversationId)
          : true;
        if (completed) {
          await removeLinkedTaskDeletionSaga(
            deletionSaga.taskId,
            deletionSaga.targetBranch,
            getLinkedDeletionSagaGeneration({
              ...taskDeletedSaga,
              ownerType: 'task',
              ownerId: deletionSaga.taskId,
            }),
          );
        } else {
          await upsertLinkedTaskDeletionSaga({
            ...taskDeletedSaga,
            lastError: useChatStore.getState().lastError ?? undefined,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      lifecycle?.assertActive();
      if (shouldReloadCatalogAfterLinkedTaskRecovery) {
        catalog = await services.listTasks();
        lifecycle?.assertActive();
        if (!isCurrentRefresh()) return;
      }
      const archivedTaskCleanupSagas = await loadArchivedTaskCleanupSagas();
      lifecycle?.assertActive();
      if (!isCurrentRefresh()) return;
      const nextMergeWorkflowRuntimeByTaskId: Record<string, MergeWorkflowRuntimeState> =
        {};
      const nextPlanFinalizationRuntimeByPlanId: Record<string, PlanFinalizationRuntimeState> = {};
      const tasks = retainWorkflowTaskOrder(get().tasks, catalog.tasks).map((task) => {
        if (isWorkflowAgentTask(task)) return task;
        const existingMergeRuntime = get().mergeWorkflowRuntimeByTaskId[task.id];
        const persistedMergeSession = task.merge_workflow ?? null;
        const shouldCarryMergeRuntime =
          Boolean(existingMergeRuntime || persistedMergeSession) &&
          task.status !== 'Completed' &&
          !task.archived_at;

        if (shouldCarryMergeRuntime) {
          const seededRuntime =
            existingMergeRuntime ||
            (persistedMergeSession
              ? buildMergeWorkflowRuntimeFromPersistedSession({
                  taskId: task.id,
                  session: persistedMergeSession,
                })
              : null);
          const runtimeState = persistedMergeSession
            ? overlayPersistedMergeWorkflowSession({
                runtime: mergeMergeWorkflowRuntimeState(
                  seededRuntime || undefined,
                  createInitialMergeWorkflowStateForTask(task)
                ),
                session: persistedMergeSession,
              })
            : mergeMergeWorkflowRuntimeState(
                seededRuntime || undefined,
                createInitialMergeWorkflowStateForTask(task)
              );
          nextMergeWorkflowRuntimeByTaskId[task.id] = runtimeState;
          task = {
            ...task,
            status: runtimeState.taskStatus,
          };
        }

        if (!isPlanFinalizationRuntimeTask(task)) {
          return task;
        }

        const runtimeState = mergePlanFinalizationRuntimeState(
          get().planFinalizationRuntimeByPlanId[task.plan_id],
          createPlanFinalizationRuntimeState(task)
        );
        nextPlanFinalizationRuntimeByPlanId[task.plan_id] = runtimeState;
        const planTaskRuntime =
          nextMergeWorkflowRuntimeByTaskId[task.id] ||
          buildInitialMergeWorkflowRuntimeState({
            taskId: task.id,
            kind: 'plan_finalization',
          });
        nextMergeWorkflowRuntimeByTaskId[task.id] = mergeMergeWorkflowRuntimeState(
          planTaskRuntime,
          {
            taskId: task.id,
            kind: 'plan_finalization',
            taskStatus: runtimeState.taskStatus,
          }
        );
        return {
          ...task,
          status: nextMergeWorkflowRuntimeByTaskId[task.id]?.taskStatus || runtimeState.taskStatus,
        };
      });
      const publishedStandaloneTasks = await buildStandalonePublicationMap(tasks);
      lifecycle?.assertActive();
      if (!isCurrentRefresh()) return;
      set({
        tasks,
        planSummaries: catalog.plans,
        hasStandaloneTasks: catalog.hasStandaloneTasks,
        publishedStandaloneTasks,
        mergeWorkflowRuntimeByTaskId: nextMergeWorkflowRuntimeByTaskId,
        planFinalizationRuntimeByPlanId: nextPlanFinalizationRuntimeByPlanId,
        archivedTaskCleanupByTaskId: Object.fromEntries(
          archivedTaskCleanupSagas.map((saga) => [saga.taskId, saga]),
        ),
        missingBaseBranchIssue: null,
        source: catalog.source,
        lastError: null,
        isLoading: false,
        lastSuccessfulCatalogLoad: {
          loadId: createSuccessfulTaskCatalogLoadId(),
          revision: (get().lastSuccessfulCatalogLoad?.revision ?? 0) + 1,
          selectedGroupId: appStateAtStart.selectedGroupId,
          selectedProjectId: appStateAtStart.selectedProjectId,
          taskIds: tasks.map((task) => task.id),
        },
      });

      const modeAfterRefresh = useAppStore.getState().mode;
      if (restoreSelection) {
        if (!isCurrentRefresh()) return;
        const { mode, selectedGroupId, selectedProjectId, standaloneProjects, projectGroups } = useAppStore.getState();
        const scopedProjectIds = getScopedProjectIds(
          { standaloneProjects, projectGroups },
          selectedGroupId,
          selectedProjectId
        );
        const selectedTaskIdFromApp = useAppStore.getState().selectedTaskId;
        const restored = selectedTaskIdFromApp && resolveTaskReference(tasks, selectedTaskIdFromApp);
        if (selectedTaskIdFromApp && (!restored || isWorkflowAgentTask(restored))) {
          useAppStore.getState().setSelectedTask(null);
        }

        const selectedTaskId = useAppStore.getState().selectedTaskId;
        if (!selectedTaskId && scopedProjectIds.length > 0 && !observeOnly) {
          try {
            const contextKey = selectedGroupId || selectedProjectId;
            const context = contextKey ? await getLocalProjectContextState(contextKey) : null;
            lifecycle?.assertActive();
            if (!isCurrentRefresh()) return;
            const latestAppState = useAppStore.getState();
            if (latestAppState.selectedTaskId || latestAppState.mode !== mode) return;
            const candidateTaskId = context?.lastTaskId;
            if (candidateTaskId) {
              const candidateTask = resolveTaskReference(tasks, candidateTaskId);
              if (candidateTask && !isWorkflowAgentTask(candidateTask) && taskMatchesAnyProjectId(candidateTask, scopedProjectIds)) {
                useAppStore.getState().setSelectedTask(candidateTaskId);
              }
            }
          } catch {
            lifecycle?.assertActive();
            // Ignore context restore failures here and keep fallback behavior.
          }
        }
      }

      const selectedTaskAfterRestore = useAppStore.getState().selectedTaskId;
      if (previousTaskCount > 0 && tasks.length === 0) {
        const appStateAfterRestore = useAppStore.getState();
        devLogger.warn('[tasks] Implement task catalog became empty after refresh.', {
          previousTaskCount,
          nextTaskCount: tasks.length,
          previousSource,
          nextSource: catalog.source,
          selectedTaskIdBeforeRefresh,
          selectedTaskIdAfterRefresh: appStateAfterRestore.selectedTaskId,
          selectedGroupId: appStateAfterRestore.selectedGroupId,
          selectedProjectId: appStateAfterRestore.selectedProjectId,
          activeArchitectPlanId: appStateAfterRestore.activeArchitectPlanId,
          activePlanTargetBranch: appStateAfterRestore.activePlanContext?.targetBranch ?? null,
        });
      }
      if (activateSelectedTask && selectedTaskAfterRestore) {
        if (isCurrentRefresh()) {
          await get().activateTask(selectedTaskAfterRestore, lifecycle);
          lifecycle?.assertActive();
          await useChatStore.getState().ensureConversationForCurrentMode(lifecycle);
          lifecycle?.assertActive();
        }
      } else if (
        restoreSelection &&
        modeAfterRefresh === 'Implement' &&
        !selectedTaskAfterRestore &&
        (selectedTaskIdBeforeRefresh || tasks.length === 0)
      ) {
        if (!isCurrentRefresh()) return;
        await useChatStore.getState().reapplySelectionForCurrentContext(lifecycle);
        lifecycle?.assertActive();
      }
    } catch (error) {
      lifecycle?.assertActive();
      if (!isCurrentRefresh()) return;
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message, publishedStandaloneTasks: {} });
    } finally {
      catalogRefreshes.delete(requestId);
      if (options?.creatingTaskId) {
        creationRefreshBarrier = null;
        releaseCreationRefresh();
      }
    }
  },

  refreshWorkflowTasks: async (lifecycle) => {
    lifecycle?.assertActive();
    if (catalogRefreshes.size || workflowCatalogRead) return;
    const catalogRevision = refreshRequestId;
    const { selectedGroupId, selectedProjectId, standaloneProjects, projectGroups } = useAppStore.getState();
    const current = () => {
      const latest = useAppStore.getState();
      return lifecycle?.isActive() !== false && catalogRevision === refreshRequestId &&
        selectedGroupId === latest.selectedGroupId && selectedProjectId === latest.selectedProjectId &&
        standaloneProjects === latest.standaloneProjects && projectGroups === latest.projectGroups;
    };
    try {
      workflowCatalogRead = services.listTasks({ persistedOnly: true });
      const catalog = await workflowCatalogRead;
      if (!current()) return;
      const previous = get().tasks;
      const workflow = catalog.tasks.filter(isWorkflowAgentTask);
      const tasks = [...previous.filter(task => !isWorkflowAgentTask(task)), ...retainWorkflowTaskOrder(previous, workflow)];
      if (new Set(tasks.map(task => task.id)).size !== tasks.length) throw new Error('Repeated workflow Task identity');
      const clearError = workflowReadError !== null && get().lastError === workflowReadError;
      workflowReadError = null;
      const workflowPlanKeys = new Set([...previous.filter(isWorkflowAgentTask), ...workflow].map(task =>
        toPlanLocatorKey({ branchName: task.workflow_execution!.source.owner.branch, planId: task.plan_id })));
      const planSummaries = [
        ...get().planSummaries.filter(plan => !workflowPlanKeys.has(plan.locatorKey)),
        ...catalog.plans.filter(plan => workflowPlanKeys.has(plan.locatorKey)),
      ];
      set({ tasks, ...(clearError ? { lastError: null } : {}), planSummaries });
    } catch (error) {
      if (!current()) return;
      workflowReadError = toServiceError(error).message;
      set({ tasks: get().tasks.map(staleWorkflowTask), lastError: workflowReadError });
    } finally {
      workflowCatalogRead = undefined;
    }
  },

  activateTask: async (taskId, lifecycle) => {
    lifecycle?.assertActive();
    const requestId = ++taskActivationRequestId;
    const appState = useAppStore.getState();
    const task = resolveTaskReference(get().tasks, taskId);
    const mergeRuntime = task ? get().mergeWorkflowRuntimeByTaskId[task.id] ?? null : null;

    if (appState.selectedTaskId !== taskId) {
      appState.setSelectedTask(taskId);
    }

    const appStateAfterSelection = useAppStore.getState();
    const selectedTaskIdAtActivation = appStateAfterSelection.selectedTaskId;
    const selectionContextKey = `${appStateAfterSelection.selectedGroupId ?? ''}::${appStateAfterSelection.selectedProjectId ?? ''}`;
    const isCurrentTaskActivation = (): boolean => {
      const currentAppState = useAppStore.getState();
      const currentTask = task ? get().getTaskById(task.id) : undefined;
      return Boolean(currentTask && task &&
        getTaskStatusMutationIdentity(currentTask) === getTaskStatusMutationIdentity(task)) &&
        requestId === taskActivationRequestId &&
        currentAppState.selectedTaskId === selectedTaskIdAtActivation &&
        `${currentAppState.selectedGroupId ?? ''}::${currentAppState.selectedProjectId ?? ''}` === selectionContextKey;
    };

    if (!task) {
      return;
    }

    if (isWorkflowAgentTask(task)) {
      if (!isCurrentTaskActivation()) return;
      set({ activeBranchName: null, activeRepositoryPath: appState.getProjectById(task.project_id)?.path ?? null,
        activeWorkspacePathOverridesByProjectId: {}, lastError: null });
      return;
    }

    if (task.archived_at) {
      if (!isCurrentTaskActivation()) return;
      set({
        activeBranchName: null,
        activeRepositoryPath: null,
        activeWorkspacePathOverridesByProjectId: {},
        lastError: null,
      });
      await syncWorkspaceRoot(null);
      lifecycle?.assertActive();
      return;
    }

    if (isManualDraftPendingInitialization(task)) {
      const draftProjectIds = [
        appState.selectedProjectId,
        ...(task.project_ids ?? []),
        task.project_id,
      ].filter((value, index, values): value is string =>
        typeof value === 'string' && value.trim().length > 0 && values.indexOf(value) === index
      );
      const projectPath =
        draftProjectIds
          .map((projectId) => appState.getProjectById(projectId)?.path ?? null)
          .find((path): path is string => typeof path === 'string' && path.trim().length > 0) ?? null;

      if (!isCurrentTaskActivation()) return;
      set({
        activeBranchName: null,
        activeRepositoryPath: projectPath,
        activeWorkspacePathOverridesByProjectId: {},
      });
      await syncWorkspaceRoot(projectPath);
      lifecycle?.assertActive();
      return;
    }

    if (isPlanFinalizationRuntimeTask(task) || mergeRuntime) {
      const { repoPath, branchName } = resolveMergeWorkflowActivationContext({
        task,
        runtime: mergeRuntime,
        preferredProjectId: appState.selectedProjectId,
        resolveRepoPath: resolveTaskRepositoryPath,
      });
      const mergeWorkspaceContext = buildMergeWorkflowWorkspaceContext(
        mergeRuntime,
        appState.selectedProjectId
      );

      if (!isCurrentTaskActivation()) return;
      set({
        activeBranchName: mergeWorkspaceContext.activeBranchName || branchName,
        activeRepositoryPath: mergeWorkspaceContext.activeRepositoryPath || repoPath,
        activeWorkspacePathOverridesByProjectId:
          mergeWorkspaceContext.activeWorkspacePathOverridesByProjectId,
      });
      await syncWorkspaceRoot(mergeWorkspaceContext.activeRepositoryPath || repoPath);
      lifecycle?.assertActive();
      return;
    }

    const executionTask = retargetTaskForCurrentAppScope(task);
    const preferredTarget = getPreferredExecutionTarget(executionTask, appState.selectedProjectId);
    const primaryTarget = preferredTarget || getPrimaryExecutionTarget(executionTask);
    const branchName = primaryTarget?.branchName || executionTask.assigned_branch;
    const targetMode = primaryTarget ? resolveExecutionTargetMode(primaryTarget) : null;
    if (targetMode && targetMode.mode !== 'git' && targetMode.mode !== 'direct') {
      if (!isCurrentTaskActivation()) return;
      const message = formatProjectExecutionError(targetMode);
      set({
        activeBranchName: null,
        activeRepositoryPath: null,
        activeWorkspacePathOverridesByProjectId: {},
        lastError: message,
      });
      await syncWorkspaceRoot(null);
      lifecycle?.assertActive();
      return;
    }

    const shouldRestoreExecutionWorkspace =
      task.draft || ['InProgress', 'AwaitingResponse', 'InReview'].includes(task.status);
    let knownWorktree = primaryTarget
      ? await inspectTargetWorktreePath(executionTask, primaryTarget, get().branchWorktrees)
      : null;
    lifecycle?.assertActive();
    if (!isCurrentTaskActivation()) return;
    if (!knownWorktree && primaryTarget && targetMode?.mode !== 'direct' && shouldRestoreExecutionWorkspace) {
      knownWorktree = await ensureTargetWorktreePath(
        executionTask,
        primaryTarget,
        get().branchWorktrees,
      );
      lifecycle?.assertActive();
    }
    if (!isCurrentTaskActivation()) return;
    if (knownWorktree) {
      if (primaryTarget) {
        set((state) => ({
          branchWorktrees: {
            ...state.branchWorktrees,
            [primaryTarget.worktreeKey]: knownWorktree,
          },
          activeBranchName: branchName,
          activeRepositoryPath: knownWorktree,
          activeWorkspacePathOverridesByProjectId: {},
        }));
      } else {
        set({
          activeBranchName: branchName,
          activeRepositoryPath: knownWorktree,
          activeWorkspacePathOverridesByProjectId: {},
        });
      }
      await syncWorkspaceRoot(knownWorktree);
      lifecycle?.assertActive();
      return;
    }

    const projectPath = primaryTarget?.projectId
      ? appState.getProjectById(primaryTarget.projectId)?.path ?? null
      : executionTask.project_id
        ? appState.getProjectById(executionTask.project_id)?.path ?? null
      : null;

    if (!isCurrentTaskActivation()) return;
    set({
      activeBranchName: branchName,
      activeRepositoryPath: projectPath,
      activeWorkspacePathOverridesByProjectId: {},
    });
    await syncWorkspaceRoot(projectPath);
    lifecycle?.assertActive();
  },

  createManualFeatureDraft: async (params) => {
    set({ lastError: null });
    assertTaskMutationRuntime('createManualFeatureDraft');
    let draftCreationStarted = false;

    try {
      if (!tauriIpc.isTauriAvailable()) {
        throw new Error('Manual features require the desktop runtime.');
      }

      assertStandaloneTaskKindCreatableForProjects(params.taskKind, params.projectIds);

      draftCreationStarted = true;
      await tauriIpc.workspaceCreateManualFeatureDraft({
        taskId: params.taskId,
        conversationId: params.conversationId,
        groupId: params.groupId ?? null,
        projectIds: params.projectIds,
        contextProjectIds: params.contextProjectIds ?? [],
        baseBranch: params.baseBranch ?? null,
        title: params.title ?? null,
        description: params.description ?? null,
        taskKind: params.taskKind,
        existingBranchName: params.existingBranchName ?? null,
        baseCommitHash: params.baseCommitHash ?? null,
      });
      await get().refreshFromPlan({ creatingTaskId: params.taskLifecycleLeaseId ? params.taskId : undefined });
      const createdTask = get().getTaskById(params.taskId);
      if (!createdTask || !isManualStandaloneTask(createdTask) || !createdTask.draft) {
        throw new Error(get().lastError || 'Le brouillon créé est absent du catalogue après actualisation.');
      }
      await syncManualFeatureTaskMetadata(createdTask, (message) => {
        set({ lastError: message });
      });
    } catch (error) {
      const normalized = toServiceError(error);
      if (draftCreationStarted) {
        try {
          const createdTask = get().getTaskById(params.taskId);
          if (createdTask && isManualStandaloneTask(createdTask)) {
            await removeManualFeatureMetadata(createdTask, true);
          }
          await deleteManualFeatureDraftDurably(params.taskId, params.taskLifecycleLeaseId);
          await get().refreshFromPlan({ creatingTaskId: params.taskLifecycleLeaseId ? params.taskId : undefined });
        } catch (rollbackError) {
          const rollbackMessage = toServiceError(rollbackError).message;
          normalized.message = `${normalized.message} Le brouillon créé n'a pas pu être annulé : ${rollbackMessage}`;
        }
      }
      set({ lastError: normalized.message });
      throw normalized;
    }
  },

  finalizeManualFeatureDraft: async (params) => {
    assertPilotTaskActionAllowed(params.taskId);
    set({ lastError: null });
    assertTaskMutationRuntime('finalizeManualFeatureDraft');

    try {
      if (!tauriIpc.isTauriAvailable()) {
        throw new Error('Manual features require the desktop runtime.');
      }

      const existingTask = get().getTaskById(params.taskId);
      assertStandaloneTaskKindCreatableForProjects(
        params.taskKind,
        existingTask?.project_ids ?? [],
      );

      await tauriIpc.workspaceFinalizeManualFeature({
        taskId: params.taskId,
        conversationId: params.conversationId ?? null,
        title: params.title,
        description: params.description,
        featureSlug: params.featureSlug,
        taskKind: params.taskKind,
      });

      await get().refreshFromPlan();
      await useTerminalStore.getState().syncTerminalDisplayMetadata({ taskId: params.taskId });
      await syncManualFeatureTaskMetadata(get().getTaskById(params.taskId), (message) => {
        set({ lastError: message });
      });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    }
  },

  revertManualFeatureToDraft: async (params) => {
    assertPilotTaskActionAllowed(params.taskId);
    set({ lastError: null });
    assertTaskMutationRuntime('revertManualFeatureToDraft');

    const existingTask = get().getTaskById(params.taskId);
    if (!existingTask) {
      set({ lastError: tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId: params.taskId }) });
      return;
    }

    if (!isManualStandaloneTask(existingTask)) {
      set({
        lastError: tTask(
          'implement.errors.revertDraftUnsupportedTask',
          'Only standalone features can be reverted to draft.'
        ),
      });
      return;
    }

    if (existingTask.draft) {
      return;
    }

    if (!acquireTaskOperation(existingTask.id, 'revert')) {
      throw new Error(getTaskCommandMutationBlockedMessage('complete'));
    }

    try {
      if (!tauriIpc.isTauriAvailable()) {
        throw new Error('Manual features require the desktop runtime.');
      }

      await withTaskLifecycleLock(existingTask.id, async (taskLifecycleLeaseId) => {
      const executionTargets = getExecutionTargetsWithRepoPaths(existingTask);
      executionTargets
        .filter((target) => !isDirectCheckpointCleanupTarget(target))
        .forEach(assertExecutionTargetRunnable);
      const gitTargets = executionTargets.filter(
        (target) =>
          !isDirectCheckpointCleanupTarget(target) &&
          isGitExecutionTarget(target) &&
          !isRepositoryRootTarget(target),
      );
      const directTargets = executionTargets.filter(isDirectCheckpointCleanupTarget);
      const directCheckpointIds = new Map(
        await Promise.all(
          directTargets.map(async (target) => [
            target.worktreeKey,
            target.checkpointId ?? await tauriIpc.directCheckpointResolveId({
              taskId: existingTask.id,
              projectPath: target.repoPath,
            }),
          ] as const),
        ),
      );
      await assertLifecycleGitTargetsSafe(gitTargets, get().branchWorktrees);
      const cleanupIdentities = await captureDurableTaskGitCleanupIdentities(gitTargets);
      let revertSaga: LinkedTaskDeletionSaga | null = null;
      if (directTargets.length > 0) {
        const now = new Date().toISOString();
        revertSaga = {
          taskId: existingTask.id,
          conversationId: params.conversationId ?? existingTask.conversation_id ?? '',
          phase: 'draft_reverting',
          draft: false,
          targetBranch: DIRECT_DRAFT_REVERT_SAGA_TARGET,
          revertTitle: params.title ?? null,
          revertDescription: params.description ?? null,
          executionTargets: executionTargets.map((target) => {
            if (isDirectCheckpointCleanupTarget(target)) {
              return {
                worktreeKey: target.worktreeKey,
                repoPath: target.repoPath,
                branchName: target.branchName,
                branchExisted: false,
                worktreeRemoved: true,
                branchRemoved: true,
                cleanupKind: 'direct' as const,
                checkpointRemoved: false,
                checkpointId: directCheckpointIds.get(target.worktreeKey),
              };
            }
            const identity = cleanupIdentities.get(target.worktreeKey)!;
            return {
              worktreeKey: target.worktreeKey,
              repoPath: target.repoPath,
              branchName: target.branchName,
              branchExisted: identity.branchExisted,
              expectedCommit: identity.expectedCommit,
              expectedWorktreePath: identity.expectedWorktreePath,
              worktreeRemoved: identity.worktreeRemoved,
              branchRemoved: !identity.branchExisted,
              cleanupKind: 'git' as const,
            };
          }),
          createdAt: now,
          updatedAt: now,
        };
        await startLinkedTaskDeletionSaga(revertSaga);
      }
      await tauriIpc.workspaceRevertManualFeatureToDraft({
        taskId: params.taskId,
        conversationId: params.conversationId ?? null,
        title: params.title ?? null,
        description: params.description ?? null,
        taskLifecycleLeaseId,
      });
      if (revertSaga) {
        revertSaga = {
          ...revertSaga,
          phase: 'draft_reverted',
          updatedAt: new Date().toISOString(),
        };
        await upsertLinkedTaskDeletionSaga(revertSaga);
        revertSaga = await resumeLinkedTaskGitCleanup(revertSaga);
        await removeLinkedTaskDeletionSaga(
          existingTask.id,
          DIRECT_DRAFT_REVERT_SAGA_TARGET,
          getLinkedDeletionSagaGeneration({
            ...revertSaga,
            ownerType: 'task',
            ownerId: existingTask.id,
          }),
        );
      } else {
        for (const target of gitTargets) {
          const identity = cleanupIdentities.get(target.worktreeKey)!;
          await tauriIpc.gitWorktreeRemove({
            repoPath: target.repoPath,
            taskId: target.worktreeKey,
            force: false,
            branchName: target.branchName,
            expectedCommit: identity.expectedCommit,
            expectedWorktreePath: identity.expectedWorktreePath,
          });

          if (identity.branchExisted) {
            await tauriIpc.gitBranchDelete({
              repoPath: target.repoPath,
              branchName: target.branchName,
              force: false,
              expectedCommit: identity.expectedCommit,
            });
          }
        }
      }

      const removedWorktreeKeys = executionTargets.map((target) => target.worktreeKey);
      set((state) => ({
        ...updateTaskRuntimeAfterCleanup(state, existingTask, removedWorktreeKeys),
        missingBaseBranchIssue: null,
      }));

      });

      await get().refreshFromPlan();
      await withTaskLifecycleLock(existingTask.id, async () => {
        await useTerminalStore.getState().syncTerminalDisplayMetadata({ taskId: params.taskId });
        await syncManualFeatureTaskMetadata(get().getTaskById(params.taskId), (message) => {
          set({ lastError: message });
        });
      });

      if (useAppStore.getState().selectedTaskId === params.taskId) {
        await get().activateTask(params.taskId);
      } else if (get().activeBranchName === null && get().activeRepositoryPath === null) {
        await syncWorkspaceRoot(null);
      }
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    } finally {
      releaseTaskOperation(existingTask.id, 'revert');
    }
  },

  deleteManualFeatureDraft: async (taskId, taskLifecycleLeaseId) => {
    set({ lastError: null });
    assertTaskMutationRuntime('deleteManualFeatureDraft');

    const existingTask = get().getTaskById(taskId);

    try {
      if (!tauriIpc.isTauriAvailable()) {
        throw new Error('Manual features require the desktop runtime.');
      }

      const removeDraft = async (leaseId: string | null) => {
        if (taskLifecycleLeaseId && existingTask && isManualStandaloneTask(existingTask)) {
          await removeManualFeatureMetadata(existingTask, true);
        }
        await deleteManualFeatureDraftDurably(taskId, leaseId);
        useOperateTabsStore.getState().clearTask(taskId);
        if (!taskLifecycleLeaseId && existingTask && isManualStandaloneTask(existingTask)) {
          try {
            await removeManualFeatureMetadata(existingTask);
          } catch (error) {
            const normalized = toServiceError(error);
            set({ lastError: normalized.message });
          }
        }
      };
      if (taskLifecycleLeaseId) await removeDraft(taskLifecycleLeaseId);
      else await withTaskLifecycleLock(taskId, removeDraft);
      await get().refreshFromPlan({ creatingTaskId: taskLifecycleLeaseId ? taskId : undefined });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    }
  },

  createMissingBaseBranch: async (issue) => {
    set({ lastError: null });
    assertImplementExecutionRuntime('createMissingBaseBranch');

    try {
      const fromRef = await resolveMissingBaseBranchSourceRef(issue.repoPath, issue.missingRef);
      await tauriIpc.gitBranchCreate({
        repoPath: issue.repoPath,
        branchName: issue.missingRef,
        fromRef,
      });
      set({ missingBaseBranchIssue: null, lastError: null });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    }
  },

  clearMissingBaseBranchIssue: () => {
    set({ missingBaseBranchIssue: null });
  },

  renameTask: async (taskId, title, options) => {
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    assertLegacyTaskOwnership(get().getTaskById(taskId), taskId);
    set({ lastError: null });
    assertTaskMutationRuntime('renameTask');

    const task = get().getTaskById(taskId);
    const nextTitle = title.trim();
    if (!task) {
      set({ lastError: tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId }) });
      return;
    }
    if (!nextTitle) {
      set({ lastError: tTask('implement.errors.renameTaskEmpty', 'Task title cannot be empty.') });
      return;
    }

    const authorizeEffect = createPilotTaskEffectGuard(
      taskId,
      task,
      options,
      JSON.stringify(getExecutionTargetsWithRepoPaths(task)),
    );

    try {
      if (isManualStandaloneTask(task)) {
        if (!tauriIpc.isTauriAvailable()) {
          if (options?.pilotActionToken) throw new Error('content_unavailable');
          set({
            tasks: get().tasks.map((candidate) =>
              candidate.id === taskId ? { ...candidate, title: nextTitle } : candidate
            ),
          });
          return;
        }

        await authorizeEffect();
        await tauriIpc.workspaceRenameManualFeature({ taskId, title: nextTitle, ...(options?.pilotActionToken ? { pilotOnly: true } : {}) });
        if (options?.pilotActionToken) {
          set(state => ({ tasks: state.tasks.map(candidate => candidate.id === taskId ? { ...candidate, title: nextTitle } : candidate) }));
        } else {
          await get().refreshFromPlan();
          await useTerminalStore.getState().syncTerminalDisplayMetadata({ taskId });
        }
        await syncManualFeatureTaskMetadata(get().getTaskById(taskId), (message) => {
          set({ lastError: message });
        }, options?.pilotActionToken ? () => authorizePilotEffect(taskId, options) : undefined);
        return;
      }

      const targetBranch = getTaskPlanStorageBranch(task);
      const plan = options?.pilotActionToken
        ? await (async () => {
            const snapshot = await readArchitectPlanSnapshot(targetBranch, task.plan_id);
            if (!snapshot || snapshot.status === 'deleted') throw new Error('content_unavailable');
            await authorizeEffect();
            return updateArchitectPlan({
              branchName: targetBranch,
              planId: task.plan_id,
              nodes: snapshot.nodes.map(node => node.id === getTaskBusinessId(task) ? { ...node, title: nextTitle } : node),
              setActive: false,
              beforeEffect: authorizeEffect,
              expectedRevision: snapshot.revision,
              pilotTaskId: getTaskBusinessId(task),
            });
          })()
        : await mutateArchitectPlanTaskStatus({ branchName: targetBranch, planId: task.plan_id }, (current) => {
            if (current.status === 'deleted') throw new Error(tTask(
              'implement.errors.unknownTaskPlan', 'Cannot update plan metadata for task {{taskId}}.', { taskId },
            ));
            return { nodes: current.nodes.map((node) => node.id === getTaskBusinessId(task) ? { ...node, title: nextTitle } : node) };
          });
      const appState = useAppStore.getState();
      if (appState.activeArchitectPlanId === plan.id) appState.setPlanNodes(plan.nodes);

      if (options?.pilotActionToken) {
        set(state => ({ tasks: state.tasks.map(candidate => candidate.id === taskId ? { ...candidate, title: nextTitle } : candidate) }));
      } else {
        await get().refreshFromPlan();
        await useTerminalStore.getState().syncTerminalDisplayMetadata({ taskId });
      }
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    }
  },

  archiveTask: async (taskId, options) => {
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    set({ lastError: null });
    assertTaskMutationRuntime('archiveTask');

    const task = get().getTaskById(taskId);
    if (!task) {
      set({ lastError: tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId }) });
      return;
    }
    if (!isManualStandaloneTask(task) || task.draft) {
      set({
        lastError: tTask(
          'implement.errors.archiveUnsupportedTask',
          'Only standalone features can be archived from Implement.'
        ),
      });
      return;
    }

    if (isTaskRuntimeActive(taskId)) {
      set({ lastError: getTaskCommandMutationBlockedMessage('archive') });
      return;
    }
    if (!acquireTaskOperation(taskId, 'archive')) {
      set({ lastError: getTaskCommandMutationBlockedMessage('archive') });
      return;
    }

    const authorizeEffect = createPilotTaskEffectGuard(
      taskId,
      task,
      options,
      JSON.stringify(getExecutionTargetsWithRepoPaths(task)),
    );

    try {
      const executionTargets = getExecutionTargetsWithRepoPaths(task);
      executionTargets
        .filter((target) => !isDirectCheckpointCleanupTarget(target))
        .forEach(assertExecutionTargetRunnable);
      const gitTargets = executionTargets.filter(
        (target) =>
          !isDirectCheckpointCleanupTarget(target) &&
          isGitExecutionTarget(target) &&
          !isRepositoryRootTarget(target),
      );
      if (options?.pilotActionToken) {
        await assertLifecycleGitTargetsSafe(gitTargets, get().branchWorktrees, true);
      }
      const cleanupIdentities = await captureDurableTaskGitCleanupIdentities(gitTargets, Boolean(options?.pilotActionToken));
      const now = new Date().toISOString();
      const preparedCleanup: ArchivedTaskCleanupSaga | null = gitTargets.length > 0
        ? {
          operationId: crypto.randomUUID(),
          taskId,
          archiveToken: null,
          targets: gitTargets.map((target) => {
            const identity = cleanupIdentities.get(target.worktreeKey)!;
            return {
              worktreeKey: target.worktreeKey,
              repoPath: target.repoPath,
              branchName: target.branchName,
              branchExisted: identity.branchExisted,
              expectedCommit: identity.expectedCommit,
              expectedWorktreePath: identity.expectedWorktreePath,
              worktreePath: identity.expectedWorktreePath,
              worktreeRemoved: identity.worktreeRemoved,
              branchRemoved: !identity.branchExisted,
              state: 'pending',
            };
          }),
          createdAt: now,
          updatedAt: now,
        }
        : null;
      if (preparedCleanup) {
        await authorizeEffect();
        await startArchivedTaskCleanupSaga(preparedCleanup);
      }
      let archiveToken: string | null = null;
      try {
        await authorizeEffect();
        const archivedFeature = await tauriIpc.workspaceArchiveManualFeature({
          taskId,
          reason: options?.reason ?? null,
          mergedAt: options?.mergedAt ?? null,
          ...(options?.pilotActionToken ? { pilotOnly: true } : {}),
        });
        archiveToken = archivedFeature.archivedAt;
      } catch (error) {
        try {
          const catalog = await tauriIpc.workspaceListTasks();
          archiveToken = catalog.tasks.find(
            (candidate) => candidate.id === taskId,
          )?.archived_at ?? null;
        } catch {
          // The mutation outcome remains ambiguous. Keep the prepared cleanup for recovery.
          throw error;
        }
        if (!archiveToken) {
          if (preparedCleanup) {
            await removeArchivedTaskCleanupSaga(taskId, preparedCleanup.operationId).catch(() => undefined);
          }
          throw error;
        }
      }

      let remainingCleanup: ArchivedTaskCleanupSaga | null = null;
      if (preparedCleanup) {
        const cleanupAfterArchive = {
          ...preparedCleanup,
          archiveToken,
          updatedAt: new Date().toISOString(),
        };
        try {
          await upsertArchivedTaskCleanupSaga(cleanupAfterArchive);
          remainingCleanup = await runArchivedTaskCleanup(cleanupAfterArchive, () => authorizeEffect());
        } catch (error) {
          remainingCleanup = {
            ...cleanupAfterArchive,
            updatedAt: new Date().toISOString(),
            lastError: toServiceError(error).message,
          };
        }
      }
      set((state) => ({
        archivedTaskCleanupByTaskId: remainingCleanup
          ? {
            ...state.archivedTaskCleanupByTaskId,
            [taskId]: remainingCleanup,
          }
          : Object.fromEntries(
            Object.entries(state.archivedTaskCleanupByTaskId).filter(
              ([candidateTaskId]) => candidateTaskId !== taskId,
            ),
          ),
      }));

      const removedKeys = new Set([
        ...executionTargets
          .filter(isDirectCheckpointCleanupTarget)
          .map((target) => target.worktreeKey),
        ...(preparedCleanup?.targets ?? [])
          .filter((target) =>
            remainingCleanup
              ? remainingCleanup.targets.find(
                (candidate) => candidate.worktreeKey === target.worktreeKey,
              )?.worktreeRemoved
              : true,
          )
          .map((target) => target.worktreeKey),
      ]);
      const removedPaths = new Set(
        Array.from(removedKeys)
          .map((key) => get().branchWorktrees[key])
          .filter((value): value is string => Boolean(value))
      );
      set((state) => ({
        branchWorktrees: Object.fromEntries(
          Object.entries(state.branchWorktrees).filter(([key]) => !removedKeys.has(key))
        ),
        activeBranchName:
          state.activeBranchName === task.assigned_branch ? null : state.activeBranchName,
        activeRepositoryPath:
          state.activeBranchName === task.assigned_branch ||
          (state.activeRepositoryPath && removedPaths.has(state.activeRepositoryPath))
            ? null
            : state.activeRepositoryPath,
        activeWorkspacePathOverridesByProjectId: {},
      }));

      if (
        get().activeBranchName === null &&
        get().activeRepositoryPath === null
      ) {
        await syncWorkspaceRoot(null);
      }

      if (useAppStore.getState().selectedTaskId === task.id) {
        useAppStore.getState().setSelectedTask(null);
      }

      if (options?.pilotActionToken) {
        set(state => ({ tasks: state.tasks.map(candidate => candidate.id === taskId ? { ...candidate, archived_at: archiveToken, merged_at: options.mergedAt ?? null } : candidate) }));
      } else await get().refreshFromPlan();
      await authorizePilotEffect(taskId, options);
      await syncManualFeatureTaskMetadata(get().getTaskById(taskId), (message) => {
        set({ lastError: message });
        }, options?.pilotActionToken ? () => authorizePilotEffect(taskId, options) : undefined);
      await authorizePilotEffect(taskId, options);
      await commitManualFeatureTaskMetadata(
        get().getTaskById(taskId) ?? task,
        `chore(metadata): archive manual feature ${taskId}`,
        (message) => {
          set({ lastError: message });
        },
        options?.pilotActionToken ? () => authorizePilotEffect(taskId, options) : undefined,
      );
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    } finally {
      releaseTaskOperation(taskId, 'archive');
    }
  },

  cleanupArchivedTask: async (taskId) => {
    if (!acquireTaskOperation(taskId, 'cleanup')) {
      throw new Error(getTaskCommandMutationBlockedMessage('archive'));
    }
    try {
      const task = get().getTaskById(taskId);
      if (!task || !isTaskArchived(task)) {
        throw new Error(
          tTask(
            'implement.errors.cleanupArchivedTaskOnly',
            'Only an archived task can be cleaned up.',
          ),
        );
      }
      let saga = get().archivedTaskCleanupByTaskId[taskId]
        ?? (await loadArchivedTaskCleanupSagas()).find((candidate) => candidate.taskId === taskId)
        ?? null;
      if (!saga) return null;
      if (!saga.archiveToken && task.archived_at) {
        saga = {
          ...saga,
          archiveToken: task.archived_at,
          updatedAt: new Date().toISOString(),
        };
        await upsertArchivedTaskCleanupSaga(saga);
      }
      const assertCurrent = async (candidate: ArchivedTaskCleanupSaga): Promise<void> => {
        const currentTask = get().getTaskById(taskId);
        const currentSaga = get().archivedTaskCleanupByTaskId[taskId]
          ?? (await loadArchivedTaskCleanupSagas()).find((entry) => entry.taskId === taskId);
        if (
          !currentTask ||
          !isTaskArchived(currentTask) ||
          currentTask.archived_at !== candidate.archiveToken ||
          currentSaga?.operationId !== candidate.operationId ||
          currentSaga?.archiveToken !== candidate.archiveToken
        ) {
          throw new Error(
            tTask(
              'implement.errors.cleanupArchivedTaskStale',
              'Cleanup stopped because the archived task changed.',
            ),
          );
        }
      };
      const remaining = await runArchivedTaskCleanup(saga, assertCurrent);
      set((state) => ({
        archivedTaskCleanupByTaskId: remaining
          ? { ...state.archivedTaskCleanupByTaskId, [taskId]: remaining }
          : Object.fromEntries(
            Object.entries(state.archivedTaskCleanupByTaskId).filter(
              ([candidateTaskId]) => candidateTaskId !== taskId,
            ),
          ),
      }));
      return remaining;
    } finally {
      releaseTaskOperation(taskId, 'cleanup');
    }
  },

  restoreTask: async (taskId) => {
    assertPilotTaskActionAllowed(taskId);
    set({ lastError: null });
    assertTaskMutationRuntime('restoreTask');

    const task = get().getTaskById(taskId);
    if (!task) {
      set({ lastError: tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId }) });
      return;
    }
    if (!isManualStandaloneTask(task) || !isTaskArchived(task)) {
      set({
        lastError: tTask(
          'implement.errors.restoreUnsupportedTask',
          'Only archived standalone features can be restored.'
        ),
      });
      return;
    }

    if (!acquireTaskOperation(taskId, 'restore')) {
      throw new Error(getTaskCommandMutationBlockedMessage('archive'));
    }

    try {
      const cleanupGeneration = get().archivedTaskCleanupByTaskId[taskId]
        ?? (await loadArchivedTaskCleanupSagas()).find((candidate) => candidate.taskId === taskId)
        ?? null;
      await tauriIpc.workspaceRestoreManualFeature(taskId);
      if (cleanupGeneration) {
        await removeArchivedTaskCleanupSaga(taskId, cleanupGeneration.operationId);
      }
      set((state) => ({
        archivedTaskCleanupByTaskId: Object.fromEntries(
          Object.entries(state.archivedTaskCleanupByTaskId).filter(
            ([candidateTaskId]) => candidateTaskId !== taskId,
          ),
        ),
      }));
      await get().refreshFromPlan();
      await syncManualFeatureTaskMetadata(get().getTaskById(taskId), (message) => {
        set({ lastError: message });
      });
      useAppStore.getState().setSelectedTask(taskId);
      await get().activateTask(taskId);
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    } finally {
      releaseTaskOperation(taskId, 'restore');
    }
  },

  deleteTask: async (taskId, options) => {
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    set({ lastError: null });
    assertTaskMutationRuntime('deleteTask');

    const task = get().getTaskById(taskId);
    if (!task) {
      set({ lastError: tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId }) });
      return;
    }
    if (!isManualStandaloneTask(task)) {
      set({
        lastError: tTask(
          'implement.errors.deleteUnsupportedTask',
          'Only standalone features can be deleted from Implement.'
        ),
      });
      return;
    }

    if (isTaskRuntimeActive(taskId)) {
      set({ lastError: getTaskCommandMutationBlockedMessage('delete') });
      return;
    }
    if (!acquireTaskOperation(taskId, 'delete')) {
      set({ lastError: getTaskCommandMutationBlockedMessage('delete') });
      return;
    }

    const authorizeEffect = createPilotTaskEffectGuard(
      taskId,
      task,
      options,
      JSON.stringify(getExecutionTargetsWithRepoPaths(task)),
    );

    let linkedConversationSaga: LinkedTaskDeletionSaga | null = null;
    let publishedTaskBlocked = false;
    try {
      await withTaskLifecycleLock(taskId, async (taskLifecycleLeaseId) => {
      if (!task.draft) {
        const published = await hasPublishedStandaloneBranch(task, Boolean(options?.pilotActionToken));
        set((state) => ({
          publishedStandaloneTasks: {
            ...state.publishedStandaloneTasks,
            [task.id]: published,
          },
        }));
        if (published) {
          set({
            lastError: tTask(
              'implement.actions.deleteBlockedPublished',
              'This feature branch has already been pushed. Archive it instead.'
            ),
          });
          publishedTaskBlocked = true;
          return;
        }
      }

      const executionTargets = getExecutionTargetsWithRepoPaths(task);
      executionTargets
        .filter((target) => !isDirectCheckpointCleanupTarget(target))
        .forEach(assertExecutionTargetRunnable);
      const gitTargets = executionTargets.filter(
        (target) =>
          !isDirectCheckpointCleanupTarget(target) &&
          isGitExecutionTarget(target) &&
          !isRepositoryRootTarget(target),
      );
      const directTargets = executionTargets.filter(isDirectCheckpointCleanupTarget);
      const directCheckpointIds = new Map(
        await Promise.all(
          directTargets.map(async (target) => [
            target.worktreeKey,
            target.checkpointId ?? await tauriIpc.directCheckpointResolveId({
              taskId: task.id,
              projectPath: target.repoPath,
            }),
          ] as const),
        ),
      );
      await assertLifecycleGitTargetsSafe(gitTargets, get().branchWorktrees, Boolean(options?.pilotActionToken));
      const cleanupIdentities = await captureDurableTaskGitCleanupIdentities(gitTargets, Boolean(options?.pilotActionToken));
      linkedConversationSaga = {
            taskId: task.id,
            ...(options?.pilotActionToken ? { requiresPilotAuthorization: true } : {}),
            conversationId: task.conversation_id ?? '',
            phase: 'prepared' as const,
            draft: task.draft,
            executionTargets: executionTargets.map((target) => {
              if (isDirectCheckpointCleanupTarget(target)) {
                return {
                  worktreeKey: target.worktreeKey,
                  repoPath: target.repoPath,
                  branchName: target.branchName,
                  branchExisted: false,
                  worktreeRemoved: true,
                  branchRemoved: true,
                  cleanupKind: 'direct' as const,
                  checkpointRemoved: false,
                  checkpointId: directCheckpointIds.get(target.worktreeKey),
                };
              }
              if (isRepositoryRootTarget(target)) {
                return {
                  worktreeKey: target.worktreeKey,
                  repoPath: target.repoPath,
                  branchName: target.branchName,
                  branchExisted: true,
                  worktreeRemoved: true,
                  branchRemoved: true,
                  cleanupKind: 'git' as const,
                };
              }
              const identity = cleanupIdentities.get(target.worktreeKey)!;
              return {
                worktreeKey: target.worktreeKey,
                repoPath: target.repoPath,
                branchName: target.branchName,
                branchExisted: identity.branchExisted,
                expectedCommit: identity.expectedCommit,
                expectedWorktreePath: identity.expectedWorktreePath,
                worktreeRemoved: identity.worktreeRemoved,
                branchRemoved: !identity.branchExisted,
                cleanupKind: 'git' as const,
              };
            }),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
      if (linkedConversationSaga) {
        await authorizeEffect();
        await startLinkedTaskDeletionSaga(linkedConversationSaga);
        linkedConversationSaga = {
          ...linkedConversationSaga,
          phase: 'task_deleting',
          updatedAt: new Date().toISOString(),
        };
        await authorizeEffect();
        await upsertLinkedTaskDeletionSaga(linkedConversationSaga);
        linkedConversationSaga = await transferArchivedCleanupToLinkedDeletion(
          linkedConversationSaga,
        );
        set((state) => ({
          archivedTaskCleanupByTaskId: Object.fromEntries(
            Object.entries(state.archivedTaskCleanupByTaskId).filter(
              ([candidateTaskId]) => candidateTaskId !== taskId,
            ),
          ),
        }));
        if (task.draft) {
          await removeManualFeatureMetadata(task, true, false);
          await authorizeEffect();
          if (options?.pilotActionToken) await tauriIpc.workspaceDeleteManualFeatureDraft(taskId, true);
          else await deleteManualFeatureDraftDurably(taskId, taskLifecycleLeaseId);
        } else {
          await authorizeEffect();
          if (options?.pilotActionToken) await tauriIpc.workspaceDeleteManualFeature(taskId, true);
          else await tauriIpc.workspaceDeleteManualFeature({ taskId, taskLifecycleLeaseId });
        }
        linkedConversationSaga = await transferArchivedCleanupToLinkedDeletion(
          linkedConversationSaga,
        );
        linkedConversationSaga = await resumeLinkedTaskGitCleanup(
          linkedConversationSaga, options?.pilotActionToken ? authorizeEffect : undefined, Boolean(options?.pilotActionToken),
        );
      } else {
        if (task.draft) {
          await removeManualFeatureMetadata(task, true, false);
          await authorizeEffect();
          if (options?.pilotActionToken) await tauriIpc.workspaceDeleteManualFeatureDraft(taskId, true);
          else await deleteManualFeatureDraftDurably(taskId, taskLifecycleLeaseId);
        } else {
          await authorizeEffect();
          if (options?.pilotActionToken) await tauriIpc.workspaceDeleteManualFeature(taskId, true);
          else await tauriIpc.workspaceDeleteManualFeature({ taskId, taskLifecycleLeaseId });
        }
        for (const target of gitTargets) {
          const identity = cleanupIdentities.get(target.worktreeKey)!;
          await authorizeEffect();
          await tauriIpc.gitWorktreeRemove({
          ...(options?.pilotActionToken ? { pilotOnly: true } : {}),
            repoPath: target.repoPath,
            taskId: target.worktreeKey,
            force: false,
            branchName: target.branchName,
            expectedCommit: identity.expectedCommit,
            expectedWorktreePath: identity.expectedWorktreePath,
          });
          if (identity.branchExisted) {
            await authorizeEffect();
            await tauriIpc.gitBranchDelete({
              ...(options?.pilotActionToken ? { pilotOnly: true } : {}),
              repoPath: target.repoPath,
              branchName: target.branchName,
              force: false,
              expectedCommit: identity.expectedCommit,
            });
          }
        }
        for (const target of directTargets) {
          await authorizeEffect();
          await tauriIpc.directCheckpointRemove({
            taskId,
            checkpointId: directCheckpointIds.get(target.worktreeKey)!,
            projectPath: target.repoPath,
          });
        }
      }

      useOperateTabsStore.getState().clearTask(taskId);
      const removedKeys = new Set(executionTargets.map((target) => target.worktreeKey));
      const removedPaths = new Set(
        Array.from(removedKeys)
          .map((key) => get().branchWorktrees[key])
          .filter((value): value is string => Boolean(value))
      );
      set((state) => ({
        branchWorktrees: Object.fromEntries(
          Object.entries(state.branchWorktrees).filter(([key]) => !removedKeys.has(key))
        ),
        activeBranchName:
          state.activeBranchName === task.assigned_branch ? null : state.activeBranchName,
        activeRepositoryPath:
          state.activeRepositoryPath && removedPaths.has(state.activeRepositoryPath)
            ? null
            : state.activeRepositoryPath,
        activeWorkspacePathOverridesByProjectId: {},
      }));
      if (get().activeBranchName === null && get().activeRepositoryPath === null) {
        await syncWorkspaceRoot(null);
      }

      let linkedConversationCleanupCompleted = true;
      if (linkedConversationSaga) {
        const taskDeletedSaga: LinkedTaskDeletionSaga = {
          ...linkedConversationSaga,
          phase: 'task_deleted',
          updatedAt: new Date().toISOString(),
        };
        let sagaPersistenceError: unknown = null;
        try {
          await authorizePilotEffect(taskId, options);
          await upsertLinkedTaskDeletionSaga(taskDeletedSaga);
          linkedConversationSaga = taskDeletedSaga;
        } catch (error) {
          sagaPersistenceError = error;
        }
        linkedConversationCleanupCompleted = task.conversation_id
          ? (await authorizePilotEffect(taskId, options), await useChatStore
              .getState()
              .completeLinkedTaskConversationDeletion(task.conversation_id, options))
          : true;
        if (linkedConversationCleanupCompleted && !sagaPersistenceError) {
          await removeLinkedTaskDeletionSaga(
            task.id,
            taskDeletedSaga.targetBranch,
            getLinkedDeletionSagaGeneration({
              ...taskDeletedSaga,
              ownerType: 'task',
              ownerId: task.id,
            }),
          );
        } else if (!linkedConversationCleanupCompleted) {
          await authorizePilotEffect(taskId, options);
          await upsertLinkedTaskDeletionSaga({
            ...taskDeletedSaga,
            lastError: useChatStore.getState().lastError ?? undefined,
            updatedAt: new Date().toISOString(),
          }).catch(() => undefined);
        }
        if (sagaPersistenceError) {
          throw toServiceError(sagaPersistenceError);
        }
      }

      try {
        await authorizePilotEffect(taskId, options);
        await removeManualFeatureMetadata(
          task,
          options?.pilotActionToken ? () => authorizePilotEffect(taskId, options) : undefined,
        );
      } catch (error) {
        const normalized = toServiceError(error);
        set({ lastError: normalized.message });
      }

      if (useAppStore.getState().selectedTaskId === task.id) {
        useAppStore.getState().setSelectedTask(null);
      }

      const cleanupStillPending = linkedConversationSaga && !linkedConversationCleanupCompleted
        ? (await loadLinkedTaskDeletionSagas()).some(
            (pending) => pending.taskId === linkedConversationSaga?.taskId,
          )
        : false;
      if (cleanupStillPending) {
        throw new Error(
          'La tâche a été supprimée, mais le nettoyage de sa conversation reste en attente et sera repris automatiquement.',
        );
      }
      });
      if (publishedTaskBlocked) return;
      await get().refreshFromPlan();
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    } finally {
      releaseTaskOperation(taskId, 'delete');
    }
  },

  reopenTask: async (taskId) => {
    assertPilotTaskActionAllowed(taskId);
    assertTaskMutationRuntime('reopenTask');

    const task = get().getTaskById(taskId);
    if (!task) {
      set({ lastError: tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId }) });
      return;
    }

    const capabilities = getTaskLifecycleCapabilities(
      task,
      get().publishedStandaloneTasks[task.id] ?? false
    );
    if (!capabilities.canReopen) {
      set({
        lastError: tTask(
          'implement.errors.reopenUnsupportedTask',
          'This task cannot be reopened.'
        ),
      });
      return;
    }

    set({ lastError: null });
    await get().setTaskStatus(taskId, 'Pending');
  },

  startTask: async (taskId, options) => {
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    const task = get().getTaskById(taskId);
    const beforeEffect = task && options?.pilotActionToken
      ? createPilotTaskEffectGuard(taskId, task, options, JSON.stringify(getExecutionTargetsWithRepoPaths(task)))
      : options?.beforeEffect;
    const result = await startupWorkflow.start(taskId, { ...options, beforeEffect });
    if (options?.pilotActionToken && (result.status === 'failed' || result.status === 'rejected')) {
      throw result.error;
    }
  },

  promoteTaskContextProjects: async (taskId, projectIds, options) => {
    assertPilotTaskActionAllowed(taskId);
    set({ lastError: null });
    assertTaskMutationRuntime('promoteTaskContextProjects');

    const task = get().getTaskById(taskId);
    if (!task) {
      const message = tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId });
      set({ lastError: message });
      throw toServiceError(message);
    }
    if (task.task_source !== 'architect' || !task.plan_id || !(task.plan_storage_branch || task.plan_target_branch)) {
      const message = tTask(
        'implement.errors.contextPromotionUnsupportedTask',
        'Context promotion is only available for Architect tasks.'
      );
      set({ lastError: message });
      throw toServiceError(message);
    }

    try {
      const promotion = await promoteArchitectTaskContextProjects({
        branchName: getTaskPlanStorageBranch(task),
        planId: task.plan_id,
        taskId: task.id,
        projectIds,
        triggerTool: options?.triggerTool ?? null,
      });

      await get().refreshFromPlan();
      const updatedTask = get().getTaskById(task.id);
      if (!updatedTask) {
        throw toServiceError(
          tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId: task.id })
        );
      }

      if (promotion.promotedProjectIds.length === 0) {
        return {
          task: updatedTask,
          promotedProjectIds: [],
        };
      }

      const { createdWorktrees, preparedTargets } = await ensureTaskExecutionTargetsReady(
        updatedTask,
        get().branchWorktrees
      );
      const appState = useAppStore.getState();
      const promotedProjectIdSet = new Set(promotion.promotedProjectIds);
      const primaryTarget =
        preparedTargets.find((target) => target.projectId === appState.selectedProjectId) ||
        preparedTargets.find((target) => promotedProjectIdSet.has(target.projectId)) ||
        preparedTargets[0];
      const primaryWorktree = primaryTarget?.worktreePath || null;

      set((state) => ({
        branchWorktrees: {
          ...state.branchWorktrees,
          ...createdWorktrees,
        },
        activeBranchName: updatedTask.assigned_branch,
        activeRepositoryPath: primaryWorktree,
        activeWorkspacePathOverridesByProjectId: {},
        missingBaseBranchIssue: null,
        lastError: null,
      }));
      await syncWorkspaceRoot(primaryWorktree);

      if (updatedTask.status !== 'InProgress') {
        await get().setTaskStatus(updatedTask.id, 'InProgress');
        await get().refreshFromPlan();
      }

      return {
        task: get().getTaskById(updatedTask.id) ?? updatedTask,
        promotedProjectIds: promotion.promotedProjectIds,
      };
    } catch (error) {
      try {
        await get().refreshFromPlan();
      } catch {
        // Keep the original promotion/provisioning failure as the user-facing error.
      }
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
      throw normalized;
    }
  },

  startReview: async (taskId) => {
    await get().setTaskStatus(taskId, 'InReview');
  },

  requestTaskChanges: async (taskId) => {
    await get().setTaskStatus(taskId, 'InProgress');
  },

  runTaskCommands: async (taskId, options) => {
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    const task = resolveTaskReference(get().tasks, taskId);
    const rejection = validateTaskCommandAdmission({
      task, closing: isAppShutdownGateActive(), available: canUseTaskCommandRuntime(),
      planMutationActive: Boolean(task?.plan_id && activePlanWorktreeMutations.has(task.plan_id)),
    });
    if (rejection) {
      const messages = {
        closing: () => tTask('shutdown.closing', 'Macro is closing.'),
        unavailable: getRemoteTaskActionUnavailableMessage,
        unknown_task: () => tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId }),
        uninitialized: () => tTask('implement.taskCommandsDraftUnsupported', 'No worktree is available until this feature is initialized from the first message.'),
        draft: () => tTask('implement.taskCommandsDraftUnsupported', 'Commands are unavailable while this task is still a draft.'),
        archived: () => tTask('implement.taskCommandsArchivedUnsupported', 'Commands are unavailable for archived tasks.'),
        plan_mutation: () => tTask('implement.taskCommandsPlanMutationActive', 'This plan is being archived or deleted. Wait for that operation to finish.'),
      };
      set({ lastError: messages[rejection]() });
      return null;
    }
    if (!task) return null;

    if (get().taskCommandRuns[taskId] || activeTaskOperations.has(taskId)) return null;
    const authorizeEffect = createPilotTaskEffectGuard(
      taskId, task, options, JSON.stringify(getExecutionTargetsWithRepoPaths(task)),
    );
    set({ lastError: null });
    return taskCommands.run({
      taskId,
      taskTitle: task.title,
      prepare: async () => {
        const executionTask = options?.pilotActionToken ? task : retargetTaskForCurrentAppScope(task);
        await authorizeEffect();
        const registry = await loadTaskProjectCommandRegistry(
          getExecutionTargets(executionTask).map((target) => target.projectId),
          options?.pilotActionToken ? configurationGetLoadedSnapshot : undefined,
        );
        const expectedRegistry = JSON.stringify(registry);
        const authorizeConfiguredEffect = async () => {
          await authorizeEffect();
          if (!options?.pilotActionToken) return;
          const current = await loadTaskProjectCommandRegistry(
            getExecutionTargets(executionTask).map(target => target.projectId),
            configurationGetLoadedSnapshot,
          );
          if (JSON.stringify(current) !== expectedRegistry) {
            throw new Error('The configured task command changed before the effect was applied.');
          }
        };
        const { createdWorktrees, preparedTargets } = await ensureTaskExecutionTargetsReady(
          task, get().branchWorktrees, registry, {
            beforeEffect: options?.pilotActionToken ? authorizeConfiguredEffect : undefined,
            signal: options?.signal,
            preserveTaskScope: Boolean(options?.pilotActionToken),
          },
        );
        await authorizeConfiguredEffect();
        set((state) => ({
          branchWorktrees: { ...state.branchWorktrees, ...createdWorktrees },
          missingBaseBranchIssue: null,
        }));
        return preparedTargets.map((target) => {
          const entry = getTaskProjectCommand(registry, target.repoPath);
          return {
            projectId: target.projectId,
            projectName: target.projectName,
            worktreePath: target.worktreePath,
            command: entry?.command ?? '',
            openTerminalOnRun: entry?.openTerminalOnRun ?? true,
            ...(options?.pilotActionToken ? {
              beforeEffect: authorizeConfiguredEffect,
              expectedBranch: isDirectEditTarget(target) ? null : target.branchName,
            } : {}),
          };
        });
      },
    });
  },

  cancelTaskCommands: (taskId) => taskCommands.cancel(taskId),

  handleTaskCommandTerminalClosed: (tabId) => taskCommands.handleTerminalClosed(tabId),

  loadMergeWorkflowReview: taskReviewWorkflow.load,

  runMergeWorkflow: taskMergeWorkflow.run,

  finishTask: async (taskId, options) => {
    assertPilotTaskActionAllowed(taskId);
    const task = get().getTaskById(taskId);
    if (task && isDirectTask(task)) {
      await get().setTaskStatus(taskId, 'Completed');
      if (get().getTaskById(taskId)?.status !== 'Completed') {
        throw new Error(
          get().lastError ||
          tTask('implement.errors.directTaskCompletionFailed', 'The direct-edit task could not be completed.')
        );
      }
      return;
    }
    await get().runMergeWorkflow(taskId, options);
  },

  completeTask: async (taskId, options) => {
    assertPilotTaskActionAllowed(taskId);
    const task = get().getTaskById(taskId);
    if (task && isDirectTask(task)) {
      await get().setTaskStatus(taskId, 'Completed');
      if (get().getTaskById(taskId)?.status !== 'Completed') {
        throw new Error(
          get().lastError ||
          tTask('implement.errors.directTaskCompletionFailed', 'The direct-edit task could not be completed.')
        );
      }
      return;
    }
    await get().runMergeWorkflow(taskId, options);
  },

  loadPlanFinalizationReview: async (planId, options) => {
    const task = get().getTaskById(buildPlanFinalizationTaskId(planId));
    if (!task) {
      return null;
    }

    const runtime = await get().loadMergeWorkflowReview(task.id, options);
    return toPlanFinalizationRuntimeFromMergeWorkflow(task, runtime);
  },

  finalizePlan: async (planId) => {
    await get().runMergeWorkflow(buildPlanFinalizationTaskId(planId));
  },

  archivePlanFromTask: async (planId) => {
    const summary = get().planSummaries.find((plan) => plan.id === planId);
    if (!summary) {
      return;
    }

    const branchName = resolveTargetBranch(summary.storageBranch);
    const taskId = buildPlanFinalizationTaskId(planId);
    if (!get().reservePlanWorktreeMutation(planId)) {
      const error = new Error(
        tTask(
          'implement.taskCommandsPlanMutationActive',
          'Stop active task commands before archiving or deleting this plan.'
        )
      );
      set({ lastError: error.message });
      throw error;
    }
    set((state) => ({
      lastError: null,
      ...applyMergeWorkflowRuntimePatch(state, taskId, {
        taskId,
        kind: 'plan_finalization',
        phase: 'archiving',
        taskStatus: 'InProgress',
        message: null,
      }),
      ...applyPlanFinalizationRuntimePatch(state, planId, {
        branchName,
        phase: 'archiving',
        taskStatus: 'InProgress',
        message: null,
      }),
    }));

    try {
      const plan = await getArchitectPlan(branchName, planId);
      if (!plan || !getArchitectPlanCrudCapabilities(plan).canArchive) {
        throw new Error(
          tTask('implement.errors.unknownTaskPlan', 'Cannot update plan metadata for task {{taskId}}.', {
            taskId: planId,
          })
        );
      }
      const { cleanup } = await archivePlanAndCleanupBranches({ branchName, planId });
      get().clearPlanRuntimeState({
        planId,
        branchName,
        deletedWorktreeKeys: cleanup.flatMap((repository) =>
          repository.deletedWorktrees.map((worktree) => worktree.worktreeKey)
        ),
      });
      if (useAppStore.getState().selectedTaskId === buildPlanFinalizationTaskId(planId)) {
        useAppStore.getState().setSelectedTask(null);
      }
      await get().refreshFromPlan();
    } catch (error) {
      const normalized = toServiceError(error);
      set((state) => ({
        lastError: normalized.message,
        ...applyMergeWorkflowRuntimePatch(state, taskId, {
          taskId,
          kind: 'plan_finalization',
          phase: 'failed',
          taskStatus: 'Failed',
          message: normalized.message,
        }),
        ...applyPlanFinalizationRuntimePatch(state, planId, {
          branchName,
          phase: 'failed',
          taskStatus: 'Failed',
          message: normalized.message,
        }),
      }));
      throw normalized;
    } finally {
      get().releasePlanWorktreeMutation(planId);
    }
  },

  resolveMergeWorkflowAutomatically: async (taskId, options) => {
    const task = get().getTaskById(taskId);
    if (!task) {
      return {
        conversationId: null,
        autoResolvedRepositoryCount: 0,
        remainingBlockedRepositoryCount: 0,
      };
    }

    let runtime = await get().loadMergeWorkflowReview(taskId, { force: true });
    if (!runtime || runtime.blockedRepositories.length === 0) {
      return {
        conversationId: null,
        autoResolvedRepositoryCount: 0,
        remainingBlockedRepositoryCount: 0,
      };
    }

    await get().activateTask(task.id);

    const autoResolvedRepositoryCount = await resolveMergeWorkflowBlockers(
      runtime,
      task,
      options?.blockerResolutionAction
    );
    if (autoResolvedRepositoryCount > 0) {
      devLogger.info('[mergeWorkflow] Resolved merge workflow blockers.', {
        taskId,
        action: options?.blockerResolutionAction,
        repositoryCount: autoResolvedRepositoryCount,
      });
      runtime = await get().loadMergeWorkflowReview(taskId, { force: true });
      await get().activateTask(task.id);
      if (!runtime || runtime.blockedRepositories.length === 0) {
        return {
          conversationId: null,
          autoResolvedRepositoryCount,
          remainingBlockedRepositoryCount: 0,
        };
      }
    }

    const promptRepositories = options?.repositoryId
      ? runtime.blockedRepositories.filter((repository) => repository.id === options.repositoryId)
      : options?.blockerResolutionAction === 'assistant'
        ? runtime.blockedRepositories.filter(isMergeWorkflowFileConflictRepository)
        : runtime.blockedRepositories;
    const scopedRepositories = (promptRepositories.length > 0 ? promptRepositories : runtime.blockedRepositories)
      .map((repository) => ({ ...repository }));
    for (const repository of scopedRepositories) {
      if (!isMergeWorkflowFileConflictRepository(repository) && !repository.mergeInProgress) continue;
      const action = isPlanFinalizationRuntimeTask(task) && repository.mergeInProgress ? 'adopt_plan' : 'start';
      const session = await serializeMergeWorkflowRepositoryOperation(repository, () => tauriIpc.gitWorkflow({
        repoPath: repository.repoPath, taskId,
        sourceBranch: repository.sourceBranchName, targetBranch: repository.targetBranchName, action,
        expectedSessionId: repository.workflowSession?.sessionId,
        ...(action === 'adopt_plan' ? { planId: task.plan_id, storageBranch: getTaskPlanStorageBranch(task) } : {}),
      }));
      if (!session || session.status !== 'conflicted') throw new Error('No owned merge conflict is available for resolution.');
      repository.workflowSession = session;
    }
    const scopedRuntime = {
      ...runtime,
      blockedRepositories: scopedRepositories,
    };

    const appState = useAppStore.getState();
    const chatStore = useChatStore.getState();
    const conversationId = await sendMergeWorkflowConflictPrompt({
      task,
      runtime: scopedRuntime,
      selectedGroupId: appState.selectedGroupId,
      selectedTaskId: appState.selectedTaskId,
      ensureConversationForCurrentMode: chatStore.ensureConversationForCurrentMode,
      createConversation: chatStore.createConversation,
      sendMessage: chatStore.sendMessage,
      activateTask: get().activateTask,
      setMode: appState.setMode,
      setSelectedTask: appState.setSelectedTask,
      internalAgentProfile: options?.internalAgentProfile ?? 'default_executor',
    });

    return {
      conversationId,
      autoResolvedRepositoryCount,
      remainingBlockedRepositoryCount: scopedRuntime.blockedRepositories.length,
    };
  },

  startMergeWorkflowManualResolution: async (taskId, repositoryId) => {
    const task = get().getTaskById(taskId);
    const currentRuntime = get().mergeWorkflowRuntimeByTaskId[taskId] ?? null;
    const runtime =
      currentRuntime?.repositories.some((candidate) => candidate.id === repositoryId)
        ? currentRuntime
        : await get().loadMergeWorkflowReview(taskId, { force: true });
    const repository = runtime?.repositories.find((candidate) => candidate.id === repositoryId);
    if (!runtime || !repository || !isMergeWorkflowFileConflictRepository(repository)) {
      return null;
    }

    const result = await serializeMergeWorkflowRepositoryOperation(repository, async () => {
      const action = task && isPlanFinalizationRuntimeTask(task) && repository.mergeInProgress ? 'adopt_plan' : 'start';
      const session = await tauriIpc.gitWorkflow({
        repoPath: repository.repoPath, taskId, sourceBranch: repository.sourceBranchName,
        targetBranch: repository.targetBranchName, action,
        expectedSessionId: repository.workflowSession?.sessionId,
        ...(action === 'adopt_plan' && task ? { planId: task.plan_id, storageBranch: getTaskPlanStorageBranch(task) } : {}),
      });
      if (!session) throw new Error('Merge session is unavailable.');
      const status = await tauriIpc.gitStatus(repository.repoPath);
      return {
        status: session.status === 'integrated' ? 'merged' : 'conflicted',
        conflictFiles: status.conflictedFiles ?? status.conflicted_files ?? [], output: session.output,
        workflowSession: session,
      };
    });
    const refreshedRuntime = await get().loadMergeWorkflowReview(taskId, { force: true });
    if (task && refreshedRuntime && result.status === 'merged') {
      const completedRuntime = evolveMergeWorkflowRuntimeRepository({
        runtime: refreshedRuntime,
        repositoryId,
        update: markMergeWorkflowRepositoryMerged,
      });
      await syncRuntimePersistence(task, completedRuntime);
    }
    return result;
  },

  completeMergeWorkflowManualResolution: async (taskId, repositoryId) => {
    const task = get().getTaskById(taskId);
    const runtime = get().mergeWorkflowRuntimeByTaskId[taskId] ??
      await get().loadMergeWorkflowReview(taskId, { force: true });
    const repository = runtime?.repositories.find((candidate) => candidate.id === repositoryId);
    if (!repository) {
      return null;
    }

    const output = await serializeMergeWorkflowRepositoryOperation(repository, () =>
      tauriIpc.gitWorkflow({
        repoPath: repository.repoPath, taskId, sourceBranch: repository.sourceBranchName,
        targetBranch: repository.targetBranchName, action: 'complete',
        expectedSessionId: repository.workflowSession?.sessionId,
      })
    );
    if (output?.status !== 'integrated') throw new Error('Merge integration was not confirmed.');
    const refreshedRuntime = await get().loadMergeWorkflowReview(taskId, { force: true });
    if (task && refreshedRuntime) {
      const completedRuntime = evolveMergeWorkflowRuntimeRepository({
        runtime: refreshedRuntime,
        repositoryId,
        update: markMergeWorkflowRepositoryMerged,
      });
      await syncRuntimePersistence(task, completedRuntime);
    }
    return output.output;
  },

  abortMergeWorkflowManualResolution: async (taskId, repositoryId) => {
    const runtime = get().mergeWorkflowRuntimeByTaskId[taskId] ??
      await get().loadMergeWorkflowReview(taskId, { force: true });
    const repository = runtime?.repositories.find((candidate) => candidate.id === repositoryId);
    if (!repository) {
      return;
    }

    await serializeMergeWorkflowRepositoryOperation(repository, () =>
      tauriIpc.gitWorkflow({
        repoPath: repository.repoPath, taskId, sourceBranch: repository.sourceBranchName,
        targetBranch: repository.targetBranchName, action: 'abort',
        expectedSessionId: repository.workflowSession?.sessionId,
      })
    );
    await get().loadMergeWorkflowReview(taskId, { force: true });
  },

  resolvePlanFinalizationAutomatically: async (planId, options) => {
    return get().resolveMergeWorkflowAutomatically(
      buildPlanFinalizationTaskId(planId),
      options
    );
  },

  markTaskAwaitingResponse: async (taskId, options) => {
    await get().setTaskStatus(taskId, 'AwaitingResponse', options);
  },

  markTaskFailed: async (taskId, options) => {
    await get().setTaskStatus(taskId, 'Failed', options);
  },

  retryTask: async (taskId, options) => {
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    const task = resolveTaskReference(get().tasks, taskId);
    if (!task) {
      set({ lastError: tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId }) });
      return;
    }

    if (task.status === 'Failed') {
      set({ lastError: null });
      if (options?.pilotActionToken) {
        await get().startTask(taskId, {
          pilotActionToken: options.pilotActionToken,
          beforeEffect: options.beforeEffect,
        });
      } else {
        await get().startTask(taskId);
      }
      return;
    }

    if (task.status === 'AwaitingResponse') {
      set({ lastError: null });
      await get().setTaskStatus(taskId, 'InProgress', options);
      return;
    }

    set({
      lastError: tTask(
        'implement.errors.retryRequiresFailedOrAwaiting',
        'Retry is only available for failed or awaiting-response tasks.'
      ),
    });
  },

  setTaskStatus: async (taskId, status, options) => {
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    assertLegacyTaskOwnership(get().getTaskById(taskId), taskId);
    set({ lastError: null });
    assertTaskMutationRuntime('setTaskStatus');

    const currentTask = resolveTaskReference(get().tasks, taskId);
    if (!currentTask) {
      set({ lastError: tTask('implement.errors.unknownTask', 'Unknown task: {{taskId}}', { taskId }) });
      return;
    }

    if (currentTask.status === status) {
      return;
    }

    if (status === 'Completed') {
      const todoError = await createTaskTodosBlockedErrorFromPlan(currentTask);
      if (todoError) {
        set({ lastError: todoError.message });
        return;
      }
      const artifactError = await createTaskArtifactsBlockedErrorFromPlan(currentTask);
      if (artifactError) {
        set({ lastError: artifactError.message });
        return;
      }
    }

    if (!canTransitionTaskStatus(currentTask.status, status)) {
      set({
        lastError: tTask(
          'implement.errors.invalidTaskTransition',
          'Invalid task status transition: {{from}} -> {{to}}.',
          { from: currentTask.status, to: status }
        ),
      });
      return;
    }

    if (DEPENDENCY_BLOCKED_TARGET_STATUSES.has(status)) {
      const planFinalizationBlockers = getIncompletePlanFinalizationTasks(currentTask, get().tasks);
      if (planFinalizationBlockers.length > 0) {
        const error = createPlanFinalizationBlockedError(planFinalizationBlockers);
        set({ lastError: error.message });
        return;
      }
    }

    if (DEPENDENCY_BLOCKED_TARGET_STATUSES.has(status) && currentTask.is_blocked) {
      const reason = currentTask.blocked_by.join(', ');
      set({
        lastError: tTask(
          'implement.errors.taskBlockedByDependencies',
          'Task is blocked by unresolved dependencies: {{reason}}',
          { reason }
        ),
      });
      return;
    }

    const taskStatusMutation = beginTaskStatusMutation(currentTask);

    const applyOptimisticTaskStatus = (): OptimisticTaskStatusSnapshot | null => {
      if (!shouldApplyOptimisticTaskStatus(currentTask, status)) {
        return null;
      }

      const appState = useAppStore.getState();
      const previousPredictedBranches =
        currentTask.task_source === 'architect' &&
        currentTask.plan_id &&
        appState.activeArchitectPlanId === currentTask.plan_id
          ? appState.predictedBranches
          : null;
      const nextTasks = applyTaskStatusLocally(get().tasks, currentTask, status);
      const optimisticPredictedBranches = previousPredictedBranches
        ? applyPredictedBranchLifecycle(
            nextTasks,
            previousPredictedBranches,
            currentTask.id,
            status
          )
        : null;

      set({
        tasks: nextTasks,
        lastError: null,
      });

      if (optimisticPredictedBranches) {
        appState.setPredictedBranches(optimisticPredictedBranches);
      }

      return {
        task: currentTask,
        optimisticStatus: status,
        previousPredictedBranches,
        optimisticPredictedBranches,
        mutationIdentity: taskStatusMutation.identity,
        mutationGeneration: taskStatusMutation.generation,
      };
    };

    const rollbackOptimisticTaskStatus = (
      snapshot: OptimisticTaskStatusSnapshot | null,
      errorMessage: string
    ) => {
      if (!snapshot) {
        set({ lastError: errorMessage });
        return;
      }

      if (!isCurrentTaskStatusMutation(snapshot)) {
        return;
      }

      const currentTask = get().tasks.find(
        (candidate) => getTaskStatusMutationIdentity(candidate) === snapshot.mutationIdentity,
      );
      if (!currentTask || currentTask.status !== snapshot.optimisticStatus) {
        return;
      }

      const currentAppState = useAppStore.getState();

      set((state) => ({
        tasks: applyTaskStatusLocally(
          state.tasks,
          currentTask,
          snapshot.task.status
        ),
        lastError: errorMessage,
      }));

      if (
        snapshot.previousPredictedBranches &&
        snapshot.optimisticPredictedBranches &&
        snapshot.task.plan_id &&
        currentAppState.activeArchitectPlanId === snapshot.task.plan_id &&
        currentAppState.predictedBranches === snapshot.optimisticPredictedBranches
      ) {
        currentAppState.setPredictedBranches(snapshot.previousPredictedBranches);
      }
    };

    if (options?.beforeEffect) {
      await options.beforeEffect();
    }
    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    const optimisticTaskStatus = applyOptimisticTaskStatus();

    const mergeRuntime = get().mergeWorkflowRuntimeByTaskId[currentTask.id] ?? null;
    if (isPlanFinalizationRuntimeTask(currentTask) || mergeRuntime) {
      const kind: MergeWorkflowKind = isPlanFinalizationRuntimeTask(currentTask)
        ? 'plan_finalization'
        : mergeRuntime?.kind || 'task_completion';
      set((state) => ({
        ...applyMergeWorkflowRuntimePatch(state, currentTask.id, {
          taskId: currentTask.id,
          kind,
          taskStatus: status,
          phase:
            status === 'Blocked'
              ? 'blocked'
              : status === 'Failed'
                ? 'failed'
                : state.mergeWorkflowRuntimeByTaskId[currentTask.id]?.phase ||
                  (kind === 'plan_finalization' ? 'ready' : 'idle'),
        }),
        lastError: null,
      }));
      return;
    }

    if (currentTask.task_source === 'standalone') {
      let persisted = false;
      try {
        if (!tauriIpc.isTauriAvailable()) {
          set({
            tasks: updateStandaloneTaskStatuses(get().tasks, taskId, status),
            lastError: null,
          });
          return;
        }

        assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
        await tauriIpc.workspaceUpdateStandaloneTaskStatus({
          taskId,
          status,
        });
        persisted = true;
        if (options?.pilotActionToken) {
          set(state => ({ tasks: updateStandaloneTaskStatuses(state.tasks, taskId, status) }));
        } else {
          await get().refreshFromPlan();
        }
        await syncManualFeatureTaskMetadata(get().getTaskById(taskId), (message) => {
          set({ lastError: message });
        }, options?.pilotActionToken ? options.beforeEffect : undefined);
      } catch (error) {
        const normalized = toServiceError(error);
        if (!persisted) {
          rollbackOptimisticTaskStatus(optimisticTaskStatus, normalized.message);
        } else {
          set({ lastError: normalized.message });
        }
      }
      return;
    }

    assertPilotTaskActionAllowed(taskId, options?.pilotActionToken);
    const persisted = await persistTaskStatusToArchitectPlan(currentTask, status, (message) => {
      set({ lastError: message });
    }, !options?.pilotActionToken, options?.pilotActionToken ? options.beforeEffect : undefined);
    if (persisted && options?.pilotActionToken) {
      set(state => ({ tasks: applyTaskStatusLocally(state.tasks, currentTask, status) }));
    }

    if (!persisted) {
      const errorMessage =
        get().lastError ||
        tTask('implement.errors.unknownTaskPlan', 'Cannot update task {{taskId}}.', {
          taskId,
        });
      if (
        status === 'AwaitingResponse' &&
        optimisticTaskStatus &&
        (isPlanMetadataMissingError(errorMessage) ||
          errorMessage.toLowerCase().includes('cannot update plan metadata') ||
          errorMessage.toLowerCase().includes('cannot update task'))
      ) {
        set({ lastError: null });
        return;
      }

      rollbackOptimisticTaskStatus(
        optimisticTaskStatus,
        errorMessage
      );
    }
  },

  clearPlanRuntimeState: ({ planId, branchName, deletedWorktreeKeys }) => {
    if (planId && branchName) {
      useChatStore.getState().discardArchitectPlanPendingDraft({ targetBranch: branchName, planId });
    }
    const appState = useAppStore.getState();
    const nextRuntimeState = clearPlanRuntimeStateSnapshot({
      currentState: get(),
      activePlanId: appState.activeArchitectPlanId,
      planId,
      deletedWorktreeKeys,
    });

    set({
      branchWorktrees: nextRuntimeState.branchWorktrees,
      activeBranchName: nextRuntimeState.activeBranchName,
      activeRepositoryPath: nextRuntimeState.activeRepositoryPath,
      activeWorkspacePathOverridesByProjectId: {},
      mergeWorkflowRuntimeByTaskId: Object.fromEntries(
        Object.entries(get().mergeWorkflowRuntimeByTaskId).filter(
          ([candidateTaskId]) =>
            !planId || candidateTaskId !== buildPlanFinalizationTaskId(planId)
        )
      ),
      planFinalizationRuntimeByPlanId: Object.fromEntries(
        Object.entries(get().planFinalizationRuntimeByPlanId).filter(([candidatePlanId]) => candidatePlanId !== planId)
      ),
    });

    if (nextRuntimeState.shouldClearActivePlan) {
      const appState = useAppStore.getState();
      appState.setActiveArchitectPlanId(null);
      appState.setActivePlanContext(null);
      appState.setPlanNodes([]);
      appState.setPredictedBranches([]);
    }

    if (nextRuntimeState.shouldSyncWorkspaceRoot) {
      void syncWorkspaceRoot(null);
    }
  },

  getMergeWorkflowRuntime: (taskId) => get().mergeWorkflowRuntimeByTaskId[taskId] ?? null,

  getPlanFinalizationRuntime: (planId) => {
    const task = get().getTaskById(buildPlanFinalizationTaskId(planId));
    if (!task) {
      return get().planFinalizationRuntimeByPlanId[planId] ?? null;
    }
    return toPlanFinalizationRuntimeFromMergeWorkflow(
      task,
      get().mergeWorkflowRuntimeByTaskId[task.id] ?? null
    );
  },

  getTaskById: (taskId) => resolveTaskReference(get().tasks, taskId),
  });
});

export type { CatalogedImplementTask as ImplementTask };
