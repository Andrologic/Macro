import { demoWorkflowJourney, openClassicTasks, operateSelectionSnapshot, useOperateSelection } from '../../services/operateWorkspace';
import { visibleTaskQueueTasks } from '../../services/taskQueueVisibility';
import { groupTaskQueueLanes, TASK_QUEUE_LANES } from '../../services/taskQueueLanes';
import { getPlanFinalizationTaskDisplayTitle } from '../../services/planFinalization';
import { getWorktreeDiagnosticTargets, type WorktreeDiagnosticTarget } from '../../services/worktreeDiagnostics';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openProjectInExternalApp } from '../../services/projectOpeners';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { getServiceRuntimeCapabilities } from '../../services';
import { useChatStore } from '../../stores/useChatStore';
import {
  getTaskLifecycleCapabilities,
  useTaskStore,
  type ImplementTask,
} from '../../stores/useTaskStore';
import {
  ALL_PROJECTS_FILTER,
  type TaskQueueStatusFilter,
  INDEFINITE_TASK_SNOOZE,
  resolveAvailableProjectFilter,
} from '../../services/viewFilterPreferences';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import {
  getArchitectPlanPrimaryName,
} from '../../services/architectPlanPresentation';
import {
  getGitFlowBaseBranch,
  repairArchitectPlanMetadata,
} from '../../services/architectPlanService';
import {
  isPlanFinalizationTask,
  taskMatchesProjectId,
} from '../../services/implementTaskCatalog';
import {
  getProjectGroupByProjectId,
  getAllProjects,
} from '../../services/globalProjects';
import {
  isProjectWorkspaceMissing,
  resolveProjectWorkspaceState,
} from '../../services/projectWorkspaceState';
import {
  getTaskRepositoryDescriptors,
} from '../../services/implementMultiRepoSummary';
import {
  resolveRunningTaskIds,
  resolveTaskQueueStatusGroup,
  resolveTaskStatusIndicatorState,
} from '../../services/taskStatusPresentation';
import type { MergeWorkflowRuntimeState } from '../../services/mergeWorkflow';
import {
  resolveTaskMergeWorkflowNextActionLabel,
  resolveTaskMergeWorkflowPresentationState,
} from '../../services/taskMergeWorkflowPresentation';
import { SidebarMenu, sidebarMenuPosition, isSidebarTextInput, type SidebarMenuPosition } from '../ui/SidebarMenu';
import { Icon, IconName } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { OperateSnoozeDialog, OperateSnoozeMenu } from '../operate/OperateSnooze';
import { formatDate } from '../../i18n/format';
import { OperateElapsed, operateRowFocusClass } from '../operate/OperateColumnParts';
import { operateBadgeClass, OperateCardLines, OperateTaskCard, requestBadgeClass } from '../operate/OperateRow';
import { isWorkflowAgentTask } from '../../services/workflowAgentTasks';
import { operateReasonPresentation } from '../operate/operateColumnModel';
import { cn } from '../../utils/cn';
import { notify } from '../ui/toastService';
import { TaskStatusIndicator } from './TaskStatusIndicator';
import type { Project, TaskStatus } from '../../types';
import { useVirtualList } from '../../hooks/useVirtualList';
import { ProjectWorkspaceEmptyState } from '../shared/ProjectWorkspaceEmptyState';
import { getDependencyBlockedMessage } from '../implement/TaskBlockedState';
import {
  presentServiceError,
  resolveDegradedErrorPresentation,
} from '../../services/degradedErrorPresentation';
import {
  getTooManyOpenFilesNotificationKey,
  isTooManyOpenFilesMessage,
  noteTooManyOpenFilesBackoff,
} from '../../services/resourcePressureBackoff';
import { retargetTaskForProjectSelection } from '../../services/projectIdentityReconciliation';
import { TaskProjectFilter, type TaskProjectFilterOption } from './TaskProjectFilter';
import { localizeTaskErrorMessage } from '../../services/taskErrorPresentation';
import { toServiceError } from '../../services/contracts/errors';
import { SearchBar } from '../ui/SearchBar';
import { filterTasksByQuery } from './taskQueueSearch';
import { resolveTaskQueueSupervision, selectTaskQueueRequestSignature, type TaskQueueAttention } from '../../services/taskQueueAttention';
import type { ArchivedTaskCleanupSaga } from '../../services/archivedTaskCleanup';
// Keep diagnostics out of the task-list startup chunk now that the legacy graph is removed.
const WorktreeDiagnosticsDialog = React.lazy(() => import('./WorktreeDiagnosticsDialog').then(module => ({ default: module.WorktreeDiagnosticsDialog })));

const ConfirmPromptModal = React.lazy(() =>
  import('../ui/ConfirmPromptModal').then((module) => ({
    default: module.ConfirmPromptModal,
  })),
);
const DemoBlueprintLaunchDialog = React.lazy(() => import('../../demo/DemoBlueprintLaunchDialog'));
interface QueueOrder {
  id: string;
  deadline?: number | null;
  priority: number;
  activityAt?: number;
}

export interface WorkflowQueueRow extends QueueOrder {
  status: Exclude<TaskQueueStatusFilter, 'all'>;
  content: React.ReactNode;
}

interface TaskQueueProps {
  inbox?: {
    rows: WorkflowQueueRow[];
    scoped: boolean;
    activeFilters: { label: string; description?: string; remove: () => void }[];
    clearFilters: () => void;
    query: string;
    onQuery: (query: string) => void;
    filters: React.ReactNode;
    tools: React.ReactNode;
    summary: React.ReactNode;
    empty: React.ReactNode;
    onProjectChange: () => void;
    projectCounts: ReadonlyMap<string, number>;
    /** Reports whether the rows shown, after every filter, include one that opens. */
    onSelectable: (selectable: boolean) => void;
  };
  className?: string;
  excludedProjectIds?: readonly string[];
}

type TaskListRow = WorkflowQueueRow | QueueOrder & {
  task: ImplementTask;
  multiRepoPresentation: MultiRepoTaskPresentation | null;
};

const statusConfig: Record<TaskStatus, { color: string; bgColor: string }> = {
  Pending: { color: 'text-muted-foreground', bgColor: 'bg-muted' },
  InProgress: { color: 'text-sky-400', bgColor: 'bg-sky-400/10' },
  AwaitingResponse: { color: 'text-amber-500', bgColor: 'bg-amber-500/10' },
  InReview: { color: 'text-sky-400', bgColor: 'bg-sky-500/10' },
  Completed: { color: 'text-emerald-500', bgColor: 'bg-emerald-500/10' },
  Failed: { color: 'text-red-400', bgColor: 'bg-red-500/10' },
  Blocked: { color: 'text-orange-400', bgColor: 'bg-orange-500/10' },
};

const readyStatusOrder: Record<TaskStatus, number> = {
  InProgress: 0,
  AwaitingResponse: 1,
  InReview: 2,
  Pending: 3,
  Blocked: 4,
  Failed: 5,
  Completed: 6,
};

interface TaskMenuPosition {
  top: number;
  left: number;
}

const TASK_MENU_WIDTH = 208;
const TASK_MENU_GAP = 6;
const TASK_MENU_VIEWPORT_PADDING = 12;
const TASK_MENU_ITEM_HEIGHT = 34;
const TASK_MENU_VERTICAL_PADDING = 8;

const getTaskMenuPosition = (
  trigger: HTMLElement | null,
  actionCount: number
): TaskMenuPosition => {
  if (!trigger) {
    return {
      top: TASK_MENU_VIEWPORT_PADDING,
      left: TASK_MENU_VIEWPORT_PADDING,
    };
  }

  const rect = trigger.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const estimatedMenuHeight = actionCount * TASK_MENU_ITEM_HEIGHT + TASK_MENU_VERTICAL_PADDING;
  const preferredLeft = rect.right - TASK_MENU_WIDTH;
  const left = Math.min(
    Math.max(TASK_MENU_VIEWPORT_PADDING, preferredLeft),
    viewportWidth - TASK_MENU_WIDTH - TASK_MENU_VIEWPORT_PADDING
  );
  const wouldOverflowBottom =
    rect.bottom + TASK_MENU_GAP + estimatedMenuHeight >
    viewportHeight - TASK_MENU_VIEWPORT_PADDING;
  const preferredTop = wouldOverflowBottom
    ? rect.top - estimatedMenuHeight - TASK_MENU_GAP
    : rect.bottom + TASK_MENU_GAP;
  const top = Math.min(
    Math.max(TASK_MENU_VIEWPORT_PADDING, preferredTop),
    viewportHeight - estimatedMenuHeight - TASK_MENU_VIEWPORT_PADDING
  );

  return { top, left };
};

interface MultiRepoTaskPresentation {
  nextActionLabel: string;
}

const TaskExecutionGraphDialog = React.lazy(() => import('./TaskExecutionGraphDialog'));

type TaskActionKey =
  | 'execution_graph'
  | 'start_review'
  | 'worktree_diagnostic'
  | 'rename'
  | 'delete'
  | 'archive'
  | 'cleanup_worktree'
  | 'restore'
  | 'reopen'
  | 'snooze'
  | 'unsnooze';

interface TaskActionDescriptor {
  key: TaskActionKey;
  label: string;
  icon: IconName;
  disabled?: boolean;
  title?: string;
  destructive?: boolean;
}

interface TaskItemProps {
  task: ImplementTask;
  mergeWorkflowRuntime?: MergeWorkflowRuntimeState | null;
  multiRepoPresentation?: MultiRepoTaskPresentation | null;
  isSelected: boolean;
  project?: Pick<Project, 'name'> | null;
  activityAt?: number;
  snoozedUntil?: number;
  onSnooze: (until: number) => void;
  snoozeShortcutMinutes?: number;
  onChangeSnoozeShortcut: (minutes: number | null) => void;
  planLabel: string;
  isAssistantRunning: boolean;
  attention?: TaskQueueAttention;
  hasResolvedUserRequest?: boolean;
  onSelect: () => void;
  actions: TaskActionDescriptor[];
  onAction: (action: TaskActionKey) => void;
}

const TaskItem: React.FC<TaskItemProps> = ({
  task,
  mergeWorkflowRuntime,
  multiRepoPresentation,
  isSelected,
  project,
  activityAt,
  snoozedUntil,
  onSnooze,
  snoozeShortcutMinutes,
  onChangeSnoozeShortcut,
  planLabel,
  isAssistantRunning,
  attention,
  hasResolvedUserRequest,
  onSelect,
  actions,
  onAction,
}) => {
  const { t } = useTranslation();
  const { t: tAgsdl, i18n } = useAgsdlTranslation();
  const [showMenu, setShowMenu] = useState(false);
  const [menuPosition, setMenuPosition] = useState<TaskMenuPosition | null>(null);
  const [snoozeMenu, setSnoozeMenu] = useState<TaskMenuPosition | null>(null);
  const [showSnoozeDialog, setShowSnoozeDialog] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const projectName = project?.name.trim();
  const status = isAssistantRunning
    ? { color: 'text-sky-400', bgColor: 'bg-sky-400/10' }
    : statusConfig[task.status] || statusConfig.Pending;
  const mergeWorkflowPresentation = useMemo(
    () =>
      resolveTaskMergeWorkflowPresentationState(
        mergeWorkflowRuntime,
        task.merge_workflow_summary ?? null,
        task.status
      ),
    [mergeWorkflowRuntime, task.merge_workflow_summary, task.status]
  );
  const indicatorState = resolveTaskStatusIndicatorState(
    task.status,
    isAssistantRunning,
    task.task_source,
    mergeWorkflowPresentation,
    task.is_blocked,
    Boolean(attention && attention.kind !== 'review'),
    hasResolvedUserRequest
  );
  const resolvedStatus =
    indicatorState === 'blocked' ||
    indicatorState === 'merge_blocked' ||
    indicatorState === 'merge_partial'
      ? statusConfig.Blocked
      : indicatorState === 'failed' || indicatorState === 'merge_failed'
        ? statusConfig.Failed
        : indicatorState === 'awaiting_response'
          ? statusConfig.AwaitingResponse
          : status;
  const showMergeWorkflowPresentation = Boolean(
    multiRepoPresentation &&
      mergeWorkflowPresentation &&
      (indicatorState === 'blocked' ||
        indicatorState === 'merging' ||
        indicatorState === 'merge_partial' ||
        indicatorState === 'merge_blocked' ||
        indicatorState === 'merge_failed')
  );
  const pendingRequestLabel = attention && attention.kind !== 'review'
    ? attention.kind === 'approval'
      ? t('implement.taskNextActionOpenApproval', 'Next: open the approval request')
      : t('implement.taskNextActionAwaitingResponse', 'Next: answer the pending request')
    : null;
  const showReviewPresentation = Boolean(multiRepoPresentation && !isAssistantRunning &&
    (task.status === 'InReview' || isPlanFinalizationTask(task)) &&
    !task.is_blocked && task.status !== 'Completed' && !task.archived_at
  );
  const lockTooltip = getDependencyBlockedMessage(task, t) ?? '';
  const waitingReason = indicatorState === 'blocked' ? lockTooltip || t('implement.statusBlocked', 'Blocked')
    : indicatorState === 'failed' ? t('implement.failed', 'Failed')
    : indicatorState === 'awaiting_response' ? t('implement.statusWaiting', 'Needs reply') : null;
  const reviewNextAction = showMergeWorkflowPresentation || showReviewPresentation
    ? multiRepoPresentation?.nextActionLabel
    : null;
  const runAttentionLabel = task.workflow_execution?.runAttention
    ? `${tAgsdl(`agsdl.execution.state.${task.workflow_execution.runAttention.state}`, task.workflow_execution.runAttention.state === 'failed' ? 'Failed' : 'Uncertain')} · ${t('implement.viewExecutionGraph', 'View workflow')}`
    : null;
  const nextAction = runAttentionLabel || pendingRequestLabel || reviewNextAction;
  const instruction = nextAction || waitingReason;
  const taskTitle = demoWorkflowJourney && task.id === 'demo-installers'
    ? 'Bilan des installateurs 1.7.2'
    : getPlanFinalizationTaskDisplayTitle(task, t);

  const needsApproval = attention?.kind === 'approval';
  const waitingBadge = indicatorState === 'awaiting_response'
    ? operateReasonPresentation[needsApproval ? 'approval' : 'question']
    : null;
  const wakeLabel = snoozedUntil === undefined ? null
    : snoozedUntil === INDEFINITE_TASK_SNOOZE ? tAgsdl('agsdl.inbox.snoozeMenu.indefinite')
      : tAgsdl('agsdl.inbox.returns', {
        time: formatDate(snoozedUntil, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }, i18n.resolvedLanguage),
      });
  const details = [
    projectName,
    wakeLabel,
    task.task_source === 'architect' && planLabel,
    task.task_source === 'plan_finalization' && t('implement.planFinalizationBadge', 'Plan finalization'),
    task.archived_at && t('implement.archives', 'Archives'),
    task.draft && t('common.draft', 'Draft'),
    instruction,
    task.description,
  ].filter(Boolean).join(' · ');
  const detailsId = React.useId();
  const actionsOpen = showMenu || snoozeMenu !== null || showSnoozeDialog;

  return (
    <>
      <OperateTaskCard selected={isSelected} pressed={isSelected} tourId="implement-task-card"
        openLabel={taskTitle} describedBy={details ? detailsId : undefined}
        openTitle={details ? `${taskTitle} · ${details}` : taskTitle} onOpen={onSelect}
        actionsOpen={actionsOpen}
        onContextMenu={event => {
          if (!actions.length) return;
          event.preventDefault(); event.stopPropagation();
          setMenuPosition(sidebarMenuPosition(event)); setShowMenu(true);
        }}
        badge={<span aria-hidden="true" data-operate-status data-task-card-badge={waitingBadge?.icon ?? indicatorState}
          className={cn(operateBadgeClass,
            waitingBadge ? requestBadgeClass(waitingBadge.icon) : resolvedStatus.bgColor)}>
          {waitingBadge ? <span data-task-status-indicator-state={indicatorState} data-task-status-indicator-layout="card">
            <Icon name={waitingBadge.icon} size={16} />
          </span> : <TaskStatusIndicator state={indicatorState} layout="card" size={16} className={resolvedStatus.color} />}
        </span>}
        actions={actions.length > 0 && (
        <button
          ref={menuButtonRef}
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            if (snoozeMenu) {
              setSnoozeMenu(null);
              return;
            }
            const nextValue = !showMenu;
            setMenuPosition(
              nextValue
                ? getTaskMenuPosition(event.currentTarget, actions.length)
                : null
            );
            setShowMenu(nextValue);
          }}
          onMouseDown={(event) => event.stopPropagation()}
          className={cn(
            'absolute right-2 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-muted-foreground transition-colors',
            operateRowFocusClass,
            actionsOpen
              ? 'bg-accent text-foreground'
              : [
                  '[@media(hover:hover)]:opacity-0',
                  'group-hover/row:opacity-100',
                  'group-focus-within/row:opacity-100',
                  'hover:bg-accent hover:text-foreground',
                ],
          )}
          title={t('implement.taskActions', 'Task actions')}
          aria-label={t('implement.taskActions', 'Task actions')} aria-haspopup="menu" aria-expanded={showMenu || snoozeMenu !== null}
        >
          <Icon name="more-vertical" size={14} />
        </button>
      )}>
        {details && <span id={detailsId} className="sr-only">{details}</span>}
        <OperateCardLines title={taskTitle} actionsOpen={actionsOpen}
          context={<span data-task-card-project title={projectName}>{projectName}</span>}
          time={wakeLabel ? <span title={wakeLabel}>{wakeLabel}</span> : activityAt !== undefined &&
            <OperateElapsed at={activityAt} ms={Date.now() - activityAt} />} />
      </OperateTaskCard>

      {showMenu && menuPosition && (
          <SidebarMenu position={menuPosition} onClose={() => setShowMenu(false)} triggerRef={menuButtonRef}
            aria-label={t('implement.taskActions', 'Task actions')} className="w-52">

            {actions.map((action) => (
              <button
                key={action.key}
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  if (action.disabled) {
                    return;
                  }
                  setShowMenu(false);
                  if (action.key === 'snooze') setSnoozeMenu(menuPosition);
                  else onAction(action.key);
                }}
                disabled={action.disabled}
                title={action.title}
                className={cn(
                  'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs',
                  action.destructive
                    ? 'text-red-500 hover:bg-red-500/10'
                    : 'text-popover-foreground hover:bg-accent',
                  action.disabled && 'cursor-not-allowed opacity-50 hover:bg-transparent'
                )}
              >
                <Icon name={action.icon} size={12} />
                <span>{action.label}</span>
              </button>
            ))}
          </SidebarMenu>
        )}
      {snoozeMenu && (
        <OperateSnoozeMenu position={snoozeMenu} triggerRef={menuButtonRef}
          onClose={() => setSnoozeMenu(null)} onCustom={() => setShowSnoozeDialog(true)}
          onSnooze={onSnooze} onIndefinite={() => onSnooze(INDEFINITE_TASK_SNOOZE)}
          shortcutMinutes={snoozeShortcutMinutes} onRemoveShortcut={() => onChangeSnoozeShortcut(null)} />
      )}
      {showSnoozeDialog && (
        <OperateSnoozeDialog onSaveShortcut={onChangeSnoozeShortcut} returnFocusRef={menuButtonRef}
          initialUntil={snoozedUntil === INDEFINITE_TASK_SNOOZE ? undefined : snoozedUntil}
          onClose={() => setShowSnoozeDialog(false)} onSnooze={onSnooze} />
      )}
    </>
  );
};

const MemoizedTaskItem = React.memo(TaskItem);

const EMPTY_PROJECT_IDS: readonly string[] = [];
const TaskQueueBase: React.FC<TaskQueueProps> = ({ className, inbox, excludedProjectIds = EMPTY_PROJECT_IDS }) => {
  const selection = useOperateSelection();
  const workflowRows = inbox?.rows;
  const scoped = inbox?.scoped ?? false;
  const projectCounts = inbox?.projectCounts;
  const [executionGraphTask, setExecutionGraphTask] = useState<ImplementTask | null>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const [isFilterPanelOpen, setIsFilterPanelOpen] = useState(false);
  const filterPanelId = React.useId();
  const [panelMenuPosition, setPanelMenuPosition] = useState<SidebarMenuPosition | null>(null);
  const { t } = useTranslation();
  const runtimeCapabilities = getServiceRuntimeCapabilities();
  const {
    selectedGroupId,
    selectedProjectId,
    selectedTaskId,
    isAppLoading,
    appLoadError,
    standaloneProjects,
    projectGroups,
    openProjectNavigator,
    openProjectGitFlowModal,
    setSelectedProject,
  } = useAppStore(useShallow((state) => ({
    selectedGroupId: state.selectedGroupId,
    selectedProjectId: state.selectedProjectId,
    selectedTaskId: state.selectedTaskId,
    isAppLoading: state.isLoading,
    appLoadError: state.lastError,
    standaloneProjects: state.standaloneProjects ?? [],
    projectGroups: state.projectGroups,
    openProjectNavigator: state.openProjectNavigator,
    openProjectGitFlowModal: state.openProjectGitFlowModal,
    setSelectedProject: state.setSelectedProject,
  })));
  const [diagnostic, setDiagnostic] = useState<{ task: ImplementTask; entries: WorktreeDiagnosticTarget[] } | null>(null);
  const getProjectById = useAppStore((state) => state.getProjectById);
  const {
    conversations,
    selectedConversationId,
    conversationRuntimeById,
    conversationCompactionStatusById,
    pendingToolApprovalByConversationId,
    selectConversation,
  } = useChatStore(useShallow((state) => ({
    conversations: state.conversations,
    selectedConversationId: state.selectedConversationId,
    conversationRuntimeById: state.conversationRuntimeById,
    conversationCompactionStatusById: state.conversationCompactionStatusById,
    pendingToolApprovalByConversationId: state.pendingToolApprovalByConversationId,
    selectConversation: state.selectConversation,
  })));
  const {
    tasks,
    planSummaries,
    publishedStandaloneTasks,
    activateTask,
    renameTask,
    archiveTask,
    restoreTask,
    deleteTask,
    reopenTask,
    mergeWorkflowRuntimeByTaskId,
    archivedTaskCleanupByTaskId,
    cleanupArchivedTask,
    refreshFromPlan,
    missingBaseBranchIssue,
    taskError,
  } = useTaskStore(useShallow((state) => ({
    tasks: state.tasks,
    planSummaries: state.planSummaries,
    publishedStandaloneTasks: state.publishedStandaloneTasks,
    activateTask: state.activateTask,
    renameTask: state.renameTask,
    archiveTask: state.archiveTask,
    restoreTask: state.restoreTask,
    deleteTask: state.deleteTask,
    reopenTask: state.reopenTask,
    mergeWorkflowRuntimeByTaskId: state.mergeWorkflowRuntimeByTaskId,
    archivedTaskCleanupByTaskId: state.archivedTaskCleanupByTaskId,
    cleanupArchivedTask: state.cleanupArchivedTask,
    refreshFromPlan: state.refreshFromPlan,
    missingBaseBranchIssue: state.missingBaseBranchIssue,
    taskError: state.lastError,
  })));
  const requestSignature = useChatStore(selectTaskQueueRequestSignature);
  const lastErrorToastRef = useRef<string | null>(null);
  const readOnlyScopeToastRef = useRef<string | null>(null);
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const startingReviewsRef = useRef(new Set<string>());
  const {
    implement: { projectId: projectFilter, status: statusFilter, showArchived, showBlockedTasks, showWithoutInteraction, snoozedUntilByTaskId, snoozeShortcutMinutes },
    setImplementProjectFilter,
    setImplementStatusFilter,
    setImplementTaskSnooze,
    setImplementSnoozeShortcut,
    setImplementShowArchived,
    setImplementShowBlockedTasks,
    setImplementShowWithoutInteraction,
    filtersHydrated,
  } = useViewFilterStore(useShallow((state) => ({
    implement: state.implement,
    setImplementProjectFilter: state.setImplementProjectFilter,
    setImplementStatusFilter: state.setImplementStatusFilter,
    setImplementTaskSnooze: state.setImplementTaskSnooze,
    setImplementSnoozeShortcut: state.setImplementSnoozeShortcut,
    setImplementShowArchived: state.setImplementShowArchived,
    setImplementShowBlockedTasks: state.setImplementShowBlockedTasks,
    setImplementShowWithoutInteraction: state.setImplementShowWithoutInteraction,
    filtersHydrated: state.isHydrated,
  })));
  const [localSearch, setLocalSearch] = useState('');
  const searchQuery = inbox?.query ?? localSearch;
  const setSearchQuery = inbox?.onQuery ?? setLocalSearch;
  const [isSearchOpen, setIsSearchOpen] = useState(() => !!searchQuery);
  const [showDemoLaunchDialog, setShowDemoLaunchDialog] = useState(false);
  const [renameTarget, setRenameTarget] = useState<ImplementTask | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<{ task: ImplementTask; action: 'archive' | 'delete' } | null>(null);
  const projectManagementDisabled = !runtimeCapabilities.projectMutation;
  const taskMutationDisabled = !runtimeCapabilities.taskMutation;
  const taskExecutionDisabled = !runtimeCapabilities.implementExecution;
  const taskMutationDisabledTitle = t(
    'implement.remoteTaskMutationUnavailable',
    'Task management actions are unavailable in remote mode.'
  );
  const taskExecutionDisabledTitle = t(
    'implement.remoteExecutionUnavailable',
    'Implementation actions are unavailable in remote mode.'
  );
  const standalonePlanLabel = t('implement.planFilterStandalone', 'No plan / standalone');

  const buildMultiRepoPresentation = useCallback((
    task: ImplementTask
  ): MultiRepoTaskPresentation | null => {
    const mergeWorkflowRuntime = mergeWorkflowRuntimeByTaskId[task.id] ?? null;
    const mergeWorkflowPresentation = resolveTaskMergeWorkflowPresentationState(
      mergeWorkflowRuntime,
      task.merge_workflow_summary ?? null,
      task.status
    );
    const repositoryDescriptors = getTaskRepositoryDescriptors(
      task,
      (projectId) => getProjectById(projectId) ?? null
    );

    if (repositoryDescriptors.length <= 1 && !mergeWorkflowPresentation && task.status !== 'InReview' && !isPlanFinalizationTask(task)) {
      return null;
    }

    let nextActionLabel = t('implement.taskNextActionStart', 'Next: start implementation');
    const resolvedStatusGroup = resolveTaskQueueStatusGroup(
      task.status,
      task.is_blocked,
      mergeWorkflowPresentation
    );

    if (resolvedStatusGroup === 'blocked' && task.is_blocked) {
      nextActionLabel = t('implement.taskNextActionBlocked', 'Next: unblock task dependencies');
    } else if (mergeWorkflowPresentation) {
      nextActionLabel = resolveTaskMergeWorkflowNextActionLabel(
        mergeWorkflowPresentation,
        t,
        {
          isPlanFinalizationTask: isPlanFinalizationTask(task),
        }
      );
    } else if (isPlanFinalizationTask(task)) {
      nextActionLabel = t('implement.taskNextActionFinalizePlan', 'Next: finalize the plan');
    } else if (task.status === 'InProgress') {
      nextActionLabel = t('implement.taskNextActionContinueImplementation', 'Next: continue implementation');
    } else if (task.status === 'AwaitingResponse') {
      nextActionLabel = t('implement.taskNextActionAwaitingResponse', 'Next: answer the pending request');
    } else if (task.status === 'InReview') {
      nextActionLabel = t(
        'implement.taskNextActionOpenReview',
        'Next: open the review'
      );
    } else if (task.status === 'Completed') {
      nextActionLabel = t('implement.taskNextActionCompleted', 'Task completed across repositories');
    } else if (task.status === 'Failed') {
      nextActionLabel = t('implement.taskNextActionRetry', 'Next: retry task');
    } else if (resolvedStatusGroup === 'blocked') {
      nextActionLabel = t('implement.taskNextActionBlocked', 'Next: unblock task dependencies');
    }

    return {
      nextActionLabel,
    };
  }, [getProjectById, mergeWorkflowRuntimeByTaskId, t]);

  const availableProjects = useMemo(
    () => getAllProjects(projectGroups, standaloneProjects).filter(project => !excludedProjectIds.includes(project.id)),
    [projectGroups, standaloneProjects, excludedProjectIds]
  );

  const retargetTaskForCurrentScope = useCallback(
    (task: ImplementTask): ImplementTask =>
      retargetTaskForProjectSelection(task, {
        standaloneProjects,
        projectGroups,
        selectedGroupId,
        selectedProjectId,
      }),
    [projectGroups, selectedGroupId, selectedProjectId, standaloneProjects]
  );
  const workspaceState = resolveProjectWorkspaceState({
    standaloneProjects,
    projectGroups,
    selectedGroupId,
    selectedProjectId,
  });
  const isWorkspaceMissing = availableProjects.length === 0 && isProjectWorkspaceMissing(workspaceState);
  const scopedReadOnlyProjects = availableProjects.filter((project) => project.isReadOnly);
  const firstReadOnlyProject = scopedReadOnlyProjects[0] ?? null;
  const isReadOnlyOnlyScope =
    availableProjects.length > 0 && availableProjects.every((project) => project.isReadOnly);
  const readOnlyCtaLabel = firstReadOnlyProject?.readOnlyReason === 'missing_git'
    ? t('projects.initializeGitAction', 'Initialize Git')
    : firstReadOnlyProject?.readOnlyReason === 'missing_initial_commit'
      ? t('projects.createInitialCommitAction', 'Create initial commit')
      : t('projects.projectSettings', 'Project settings');

  useEffect(() => {
    if (!isReadOnlyOnlyScope) {
      readOnlyScopeToastRef.current = null;
      return;
    }

    const notificationKey = `implement-read-only-scope:${selectedGroupId || selectedProjectId || 'workspace'}`;
    if (readOnlyScopeToastRef.current === notificationKey) {
      return;
    }

    readOnlyScopeToastRef.current = notificationKey;
    const title = t(
      'projects.readOnlyWorkspaceTitle',
      'This scope is currently read-only.'
    );
    const description = t(
      'projects.readOnlyWorkspaceImplementBody',
      'Implementation needs at least one editable project. Read-only projects stay available for navigation, search, and context.'
    );
    const canOpenSettings = Boolean(firstReadOnlyProject) && !projectManagementDisabled;
    const openReadOnlyProjectSettings = () => {
      if (!firstReadOnlyProject || projectManagementDisabled) {
        return;
      }
      setSelectedProject(firstReadOnlyProject.id);
      openProjectGitFlowModal(firstReadOnlyProject.id);
    };

    if (canOpenSettings) {
      notify.actionRequired(title, {
        notificationKey,
        tone: 'warning',
        description,
        category: 'task_attention_required',
        actions: [
          {
            label: readOnlyCtaLabel,
            variant: 'primary',
            onClick: openReadOnlyProjectSettings,
          },
        ],
      });
      return;
    }

    notify.warning(title, {
      notificationKey,
      description,
      category: 'task_attention_required',
    });
  }, [
    firstReadOnlyProject,
    isReadOnlyOnlyScope,
    projectManagementDisabled,
    readOnlyCtaLabel,
    openProjectGitFlowModal,
    selectedGroupId,
    selectedProjectId,
    setSelectedProject,
    t,
  ]);

  const runningTaskIds = useMemo(
    () =>
      resolveRunningTaskIds({
        conversations,
        tasks,
        selectedConversationId,
        selectedTaskId,
        conversationRuntimeById,
        conversationCompactionStatusById,
      }),
    [
      conversationCompactionStatusById,
      conversationRuntimeById,
      conversations,
      selectedConversationId,
      selectedTaskId,
      tasks,
    ]
  );

  const { attentionByTaskId, resolvedWaitTaskIds } = useMemo(() => resolveTaskQueueSupervision({
    tasks, conversations, requestStateByConversationId: Object.fromEntries(JSON.parse(requestSignature)),
    questionnaireDraftsByConversationId: {}, pendingToolApprovalByConversationId, runningTaskIds, mergeWorkflowRuntimeByTaskId,
  }), [tasks, conversations, requestSignature, pendingToolApprovalByConversationId, runningTaskIds, mergeWorkflowRuntimeByTaskId]);

  const taskChatActivity = useMemo(() => {
    const byConversation = new Map<string, number>();
    const byTask = new Map<string, number>();
    for (const chat of conversations) {
      if (chat.scope_mode !== 'Implement' || !chat.task_id) continue;
      const at = Date.parse(chat.updated_at);
      if (!Number.isFinite(at)) continue;
      byConversation.set(chat.id, at);
      byTask.set(chat.task_id, Math.max(at, byTask.get(chat.task_id) ?? at));
    }
    return { byConversation, byTask };
  }, [conversations]);

  const { queueVisibleTasks, statusFilterTasks } = useMemo(() => {
    const conversationTasks = tasks.filter(task => task.task_source !== 'agsdl');
    const visibleTasks = (includeBackground: boolean) => visibleTaskQueueTasks(conversationTasks, {
      showBlockedTasks, showWithoutInteraction: includeBackground, showArchived, runningTaskIds, attentionByTaskId, mergeWorkflowRuntimeByTaskId,
    });
    const queueVisibleTasks = visibleTasks(showWithoutInteraction);
    const statusFilterTasks = showWithoutInteraction ? queueVisibleTasks : visibleTasks(true);
    if (demoWorkflowJourney) {
      const visibleIds = new Set(queueVisibleTasks.map(task => task.id));
      queueVisibleTasks.push(...conversationTasks.filter(task => !task.archived_at && !visibleIds.has(task.id) &&
        (task.id === selectedTaskId || (task.plan_id && !task.id.startsWith('demo-') && task.status === 'Completed'))));
    }
    return { queueVisibleTasks, statusFilterTasks };
  }, [tasks, selectedTaskId, showBlockedTasks, showWithoutInteraction, showArchived, runningTaskIds, attentionByTaskId, mergeWorkflowRuntimeByTaskId]);

  const projectFilterOptions = useMemo<TaskProjectFilterOption[]>(
    () => availableProjects.map((project) => ({
      id: project.id,
      name: project.name,
      path: project.path,
      groupName: getProjectGroupByProjectId(projectGroups, project.id)?.name ?? null,
      taskCount: (projectCounts?.get(project.id) ?? 0) + queueVisibleTasks.filter((task) =>
        !task.archived_at &&
        (task.status !== 'Completed' || !!task.workflow_execution?.runAttention) &&
        taskMatchesProjectId(task, project.id)
      ).length,
      isReadOnly: Boolean(project.isReadOnly),
      directEdit: project.directEdit,
      gitSetupState: project.gitSetupState,
      gitFlowSettings: project.gitFlowSettings,
    })),
    [availableProjects, projectGroups, queueVisibleTasks, projectCounts]
  );
  const availablePlanSummaries = planSummaries;

  const planPrimaryNamesById = useMemo(() => {
    return new Map(
      availablePlanSummaries.map((plan) => [
        plan.id,
        getArchitectPlanPrimaryName(plan),
      ])
    );
  }, [availablePlanSummaries]);
  useEffect(() => {
    if (!filtersHydrated || isAppLoading || appLoadError) return;
    const availableFilter = resolveAvailableProjectFilter(
      projectFilter,
      availableProjects.map((project) => project.id),
    );
    if (availableFilter !== projectFilter) {
      setImplementProjectFilter(availableFilter);
    }
  }, [
    appLoadError,
    availableProjects,
    filtersHydrated,
    isAppLoading,
    projectFilter,
    setImplementProjectFilter,
  ]);

  const projectFilteredTasks = useMemo(() => {
    if (projectFilter === ALL_PROJECTS_FILTER) {
      return statusFilterTasks;
    }
    return statusFilterTasks.filter((task) => taskMatchesProjectId(task, projectFilter));
  }, [projectFilter, statusFilterTasks]);
  const taskQueueStatusGroupById = useMemo(
    () => new Map(
      projectFilteredTasks.map((task) => [
        task.id,
        task.workflow_execution?.runAttention ? 'waiting' : resolveTaskQueueStatusGroup(
          task.status,
          task.is_blocked,
          resolveTaskMergeWorkflowPresentationState(
            mergeWorkflowRuntimeByTaskId[task.id] ?? null,
            task.merge_workflow_summary ?? null,
            task.status
          ),
          runningTaskIds.has(task.id),
          Boolean(attentionByTaskId.get(task.id) && attentionByTaskId.get(task.id)?.kind !== 'review'),
          resolvedWaitTaskIds.has(task.id)
        ),
      ])
    ),
    [attentionByTaskId, resolvedWaitTaskIds, mergeWorkflowRuntimeByTaskId, projectFilteredTasks, runningTaskIds]
  );
  const totalActiveTaskCount = useMemo(
    () => queueVisibleTasks.filter((task) => !task.archived_at && (task.status !== 'Completed' || !!task.workflow_execution?.runAttention)).length,
    [queueVisibleTasks]
  );
  const archivedTaskCount = useMemo(() => new Set(tasks.filter(task =>
    task.archived_at && task.task_source !== 'agsdl' &&
    (projectFilter === ALL_PROJECTS_FILTER || taskMatchesProjectId(task, projectFilter))
  ).map(task => task.id)).size, [tasks, projectFilter]);

  const [snoozeCheckedAt, setSnoozeCheckedAt] = useState(Date.now);
  const { snoozedIds, nextSnoozeExpiry } = useMemo(() => {
    const snoozedIds = new Set<string>();
    let nextSnoozeExpiry = Infinity;
    for (const task of tasks) {
      const until = snoozedUntilByTaskId?.[task.id] ?? 0;
      if ((until !== INDEFINITE_TASK_SNOOZE && until <= snoozeCheckedAt) || task.archived_at || task.draft || task.status === 'Completed' || task.task_source === 'agsdl') continue;
      snoozedIds.add(task.id);
      if (until !== INDEFINITE_TASK_SNOOZE) nextSnoozeExpiry = Math.min(nextSnoozeExpiry, until);
    }
    return { snoozedIds, nextSnoozeExpiry };
  }, [tasks, snoozedUntilByTaskId, snoozeCheckedAt]);
  useEffect(() => {
    if (!Number.isFinite(nextSnoozeExpiry)) return;
    const delay = Math.min(2_147_483_647, Math.max(0, nextSnoozeExpiry - Date.now()));
    const timer = window.setTimeout(() => setSnoozeCheckedAt(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [nextSnoozeExpiry, snoozeCheckedAt]);

  const snoozedTasks = useMemo(() => [...new Map(tasks.filter(task =>
    task.task_source !== 'agsdl' && snoozedIds.has(task.id) && (projectFilter === ALL_PROJECTS_FILTER || taskMatchesProjectId(task, projectFilter))
  ).map(task => [task.id, task])).values()], [tasks, snoozedIds, projectFilter]);
  const taskLanes = useMemo(() => groupTaskQueueLanes(
    projectFilteredTasks.filter(task => !snoozedIds.has(task.id)), taskQueueStatusGroupById, true
  ), [projectFilteredTasks, snoozedIds, taskQueueStatusGroupById]);

  const filteredTasks = useMemo(() => {
    if (statusFilter === 'snoozed') return snoozedTasks;
    if (statusFilter !== 'all') return taskLanes[statusFilter];
    return queueVisibleTasks.filter(task => !snoozedIds.has(task.id) &&
      (projectFilter === ALL_PROJECTS_FILTER || taskMatchesProjectId(task, projectFilter)));
  }, [queueVisibleTasks, projectFilter, statusFilter, snoozedIds, snoozedTasks, taskLanes]);

  const getTaskPlanLabel = (task: ImplementTask): string => {
    if (task.task_source === 'standalone') {
      return standalonePlanLabel;
    }

    return planPrimaryNamesById.get(task.plan_id) || task.plan_title || standalonePlanLabel;
  };

  const getStartReviewDisabledReason = (
    task: ImplementTask,
    busy = runningTaskIds.has(task.id) || attentionByTaskId.get(task.id)?.kind === 'approval',
  ): string | undefined => {
    if (!getServiceRuntimeCapabilities().taskMutation) return taskMutationDisabledTitle;
    if (busy || pendingTaskId === task.id) {
      return t('implement.startReviewBusy', 'Finish the current turn or resolve the tool approval before starting review.');
    }
    if (task.archived_at || task.draft || task.is_blocked || isPlanFinalizationTask(task) ||
      !['InProgress', 'AwaitingResponse'].includes(task.status)) {
      return t('implement.startReviewUnavailable', 'This task cannot enter review in its current state.');
    }
    return undefined;
  };

  const buildTaskActions = (task: ImplementTask): TaskActionDescriptor[] => {
    if (demoWorkflowJourney || isWorkflowAgentTask(task)) {
      return [{ key: 'execution_graph', label: t('implement.viewExecutionGraph', 'View workflow'), icon: 'workflow' }];
    }

    const capabilities = getTaskLifecycleCapabilities(
      task,
      publishedStandaloneTasks[task.id] ?? false
    );
    const archived = Boolean(task.archived_at);
    if (isPlanFinalizationTask(task)) return [];
    const actions: TaskActionDescriptor[] = [];
    if (!archived && !task.draft && task.status !== 'Completed') {
      const isSnoozed = snoozedIds.has(task.id);
      actions.push({
        key: 'snooze',
        label: isSnoozed
          ? t('agsdl.inbox.menu.editSnooze', 'Change snooze…', { ns: 'agsdl' })
          : t('agsdl.inbox.menu.snooze', 'Snooze…', { ns: 'agsdl' }),
        icon: 'clock',
        disabled: !filtersHydrated,
      });
      if (isSnoozed) actions.push({
        key: 'unsnooze', label: t('agsdl.inbox.cancelTaskSnooze', 'Cancel snooze', { ns: 'agsdl' }), icon: 'clock',
      });
    }
    if (capabilities.canRename) actions.push({
      key: 'rename',
      label: t('common.rename', 'Rename'),
      icon: 'edit',
      disabled: taskMutationDisabled,
      title: taskMutationDisabled ? taskMutationDisabledTitle : undefined,
    });

    if (task.task_source !== 'agsdl' && !archived && !task.draft && ['InProgress', 'AwaitingResponse'].includes(task.status)) {
      const reason = getStartReviewDisabledReason(task);
      actions.push({ key: 'start_review', label: t('implement.startReview', 'Start review'), icon: 'eye', disabled: Boolean(reason), title: reason });
    }

    if (capabilities.canReopen) {
      actions.push({
        key: 'reopen',
        label: t('implement.reopenTask', 'Reopen'),
        icon: 'rotate-ccw',
        disabled: taskMutationDisabled,
        title: taskMutationDisabled ? taskMutationDisabledTitle : undefined,
      });
    }

    if (archived && capabilities.canRestore) {
      actions.push({
        key: 'restore',
        label: t('implement.restoreTask', 'Restore'),
        icon: 'rotate-ccw',
        disabled: taskMutationDisabled,
        title: taskMutationDisabled ? taskMutationDisabledTitle : undefined,
      });
    }

    if (archived && archivedTaskCleanupByTaskId[task.id]) {
      actions.push({
        key: 'cleanup_worktree',
        label: t('implement.cleanupArchivedTaskWorktree', 'Clean up worktree'),
        icon: 'folder',
        disabled: taskMutationDisabled,
        title: taskMutationDisabled ? taskMutationDisabledTitle : undefined,
      });
    }

    if (getWorktreeDiagnosticTargets(task, getProjectById).length > 0) {
      actions.push({ key: 'worktree_diagnostic', label: t('implement.worktreeDiagnostic.title'), icon: 'folder-git-2' });
    }

    if (!archived && capabilities.canArchive) {
      actions.push({
        key: 'archive',
        label: t('common.archive', 'Archive'),
        icon: 'archive',
        disabled: taskMutationDisabled,
        title: taskMutationDisabled ? taskMutationDisabledTitle : undefined,
      });
    }

    if (task.task_source === 'standalone') {
      actions.push({
        key: 'delete',
        label: t('common.delete', 'Delete'),
        icon: 'trash',
        destructive: true,
        disabled: taskMutationDisabled || !capabilities.canDelete,
        title:
          taskMutationDisabled
            ? taskMutationDisabledTitle
            : capabilities.deleteBlockReason || undefined,
      });
    }

    return actions;
  };

  const handleTaskAction = async (task: ImplementTask, action: TaskActionKey) => {
    if (action === 'unsnooze') {
      setImplementTaskSnooze(task.id, null);
      return;
    }
    if (action === 'execution_graph') { setExecutionGraphTask(task); return; }
    if (action === 'start_review') {
      if (startingReviewsRef.current.has(task.id)) return;
      const chat = useChatStore.getState();
      const currentTasks = useTaskStore.getState().tasks;
      const running = resolveRunningTaskIds({
        ...chat, tasks: currentTasks, selectedTaskId: useAppStore.getState().selectedTaskId,
      });
      const attention = resolveTaskQueueSupervision({ ...chat, tasks: currentTasks, runningTaskIds: running });
      const currentTask = useTaskStore.getState().getTaskById(task.id);
      const reason = currentTask ? getStartReviewDisabledReason(currentTask,
        running.has(task.id) || attention.attentionByTaskId.get(task.id)?.kind === 'approval')
        : t('implement.startReviewUnavailable', 'This task cannot enter review in its current state.');
      if (reason) { notify.error(reason); return; }
      startingReviewsRef.current.add(task.id);
      setPendingTaskId(task.id);
      try {
        await useTaskStore.getState().startReview(task.id);
        if (useTaskStore.getState().getTaskById(task.id)?.status !== 'InReview') {
          throw new Error(useTaskStore.getState().lastError || t('implement.startReviewUnavailable', 'This task cannot enter review in its current state.'));
        }
        notify.info(t('implement.startReviewReady', 'Task is in review. Send your next message in its conversation to start the reviewer.'));
      } catch (error) {
        notify.error(toServiceError(error).message);
      } finally {
        startingReviewsRef.current.delete(task.id);
        setPendingTaskId((current) => current === task.id ? null : current);
      }
      return;
    }
    if (action === 'worktree_diagnostic') {
      setDiagnostic({ task, entries: getWorktreeDiagnosticTargets(task, getProjectById) });
      return;
    }
    if (taskMutationDisabled) {
      notify.error(taskMutationDisabledTitle);
      return;
    }
    if (action === 'rename') {
      setRenameTarget(task);
      return;
    }
    if (action === 'cleanup_worktree') {
      setPendingTaskId(task.id);
      try {
        const remaining = await cleanupArchivedTask(task.id);
        if (remaining) {
          showArchivedCleanupNotification(remaining);
        } else {
          notify.success(
            t('implement.archivedTaskCleanupComplete', 'Worktree cleanup completed'),
          );
        }
      } finally {
        setPendingTaskId((current) => (current === task.id ? null : current));
      }
      return;
    }
    if (action === 'archive' || action === 'delete') {
      setConfirmTarget({ task, action });
      return;
    }

    setPendingTaskId(task.id);
    try {
      if (action === 'restore') {
        await restoreTask(task.id);
      } else if (action === 'reopen') {
        await reopenTask(task.id);
      }
    } catch (error) {
      const message = toServiceError(error).message;
      lastErrorToastRef.current = `${task.id}:${message}`;
      notify.error(localizeTaskErrorMessage(message, (key, options) => String(t(key, options))));
    } finally {
      setPendingTaskId((current) => (current === task.id ? null : current));
    }
  };

  function showArchivedCleanupNotification(saga: ArchivedTaskCleanupSaga): void {
    const target = saga.targets.find((candidate) => !candidate.worktreeRemoved || !candidate.branchRemoved)
      ?? saga.targets[0];
    if (!target) return;
    const isBranchOnly = target.worktreeRemoved && !target.branchRemoved;
    const isDirty = target.state === 'dirty' && !target.worktreeRemoved;
    const description = isBranchOnly
      ? t(
        'implement.archivedTaskBranchCleanupPendingDescription',
        'The worktree has already been removed, but Macro could not remove {{branch}}. The branch remains in {{path}}.',
        {
          branch: target.branchName,
          path: target.repoPath,
        },
      )
      : isDirty
      ? t(
        'implement.archivedTaskDirtyWorktreeDescription',
        'The task is archived, but {{branch}} still has local changes in {{path}}. Resolve them, then retry cleanup.',
        {
          branch: target.branchName,
          path: target.worktreePath || target.repoPath,
        },
      )
      : t(
        'implement.archivedTaskCleanupPendingDescription',
        'The task is archived, but Macro could not finish cleaning {{branch}}. The worktree was preserved at {{path}}.',
        {
          branch: target.branchName,
          path: target.worktreePath || target.repoPath,
        },
      );
    notify.actionRequired(
      t('implement.archivedTaskCleanupPending', 'Task archived, cleanup pending'),
      {
        notificationKey: `archived-task-cleanup:${saga.taskId}`,
        category: 'task_attention_required',
        tone: 'warning',
        duration: 12000,
        closeButton: true,
        description,
        actions: [
          ...(!target.worktreeRemoved && target.worktreePath
            ? [{
              label: t('implement.openWorktree', 'Open worktree'),
              variant: 'secondary' as const,
              onClick: () => {
                void openProjectInExternalApp({ targetPath: target.worktreePath!, action: 'files', fallbackToSystemFiles: true }).catch((error) => {
                  notify.error(
                    t('implement.openWorktreeFailed', 'Could not open the worktree'),
                    { description: toServiceError(error).message },
                  );
                });
              },
            }]
            : isBranchOnly
              ? [{
                label: t('implement.openRepository', 'Open repository'),
                variant: 'secondary' as const,
                onClick: () => {
                  void openProjectInExternalApp({ targetPath: target.repoPath, action: 'files', fallbackToSystemFiles: true }).catch((error) => {
                    notify.error(
                      t('implement.openRepositoryFailed', 'Could not open the repository'),
                      { description: toServiceError(error).message },
                    );
                  });
                },
              }]
              : []),
          {
            label: t('common.retry', 'Retry'),
            variant: 'primary' as const,
            onClick: () => {
              void cleanupArchivedTask(saga.taskId)
                .then((remaining) => {
                  if (remaining) {
                    showArchivedCleanupNotification(remaining);
                  } else {
                    notify.success(
                      t('implement.archivedTaskCleanupComplete', 'Worktree cleanup completed'),
                    );
                  }
                })
                .catch((error) => {
                  notify.error(toServiceError(error).message);
                });
            },
          },
        ],
      },
    );
  }

  const searchedTasks = useMemo(
    () => scoped ? [] : filterTasksByQuery(filteredTasks, searchQuery),
    [scoped, searchQuery, filteredTasks],
  );

  const draftTasks = useMemo(
    () => searchedTasks.filter((task) => task.draft),
    [searchedTasks]
  );

  const tasksByStatusGroup = useMemo(() => {
    const groups = groupTaskQueueLanes(searchedTasks, taskQueueStatusGroupById, true);
    Object.values(groups).forEach(group => group.sort((a, b) => {
      const byStatus = (readyStatusOrder[a.status] ?? Number.MAX_SAFE_INTEGER) - (readyStatusOrder[b.status] ?? Number.MAX_SAFE_INTEGER);
      return byStatus || a.sequence_index - b.sequence_index;
    }));
    return groups;
  }, [searchedTasks, taskQueueStatusGroupById]);

  const multiRepoPresentationByTaskId = useMemo(() => {
    const map = new Map<string, MultiRepoTaskPresentation | null>();
    searchedTasks.forEach((task) => {
      map.set(task.id, buildMultiRepoPresentation(task));
    });
    return map;
  }, [buildMultiRepoPresentation, searchedTasks]);
  const taskListRows = useMemo<TaskListRow[]>(() => {
    const orderedTasks = [...draftTasks, ...TASK_QUEUE_LANES.flatMap(lane => tasksByStatusGroup[lane])];
    const rows: TaskListRow[] = orderedTasks.map(task => ({
      id: `task:${task.id}`,
      task,
      priority: attentionByTaskId.has(task.id) ? 0 : task.status === 'Failed' || task.is_blocked ? 1
        : task.status === 'Completed' ? 5 : 3,
      activityAt: taskChatActivity.byConversation.get(task.conversation_id ?? '') ?? taskChatActivity.byTask.get(task.id),
      multiRepoPresentation: task.draft ? null : multiRepoPresentationByTaskId.get(task.id) ?? null,
    }));
    if (!workflowRows) return rows;
    for (const row of workflowRows) {
      if (statusFilter === 'all' ? row.status !== 'snoozed' : row.status === statusFilter) rows.push(row);
    }
    return rows.sort((a, b) => a.priority - b.priority ||
      (a.deadline ?? Infinity) - (b.deadline ?? Infinity) ||
      (b.activityAt ?? 0) - (a.activityAt ?? 0));
  }, [draftTasks, multiRepoPresentationByTaskId, tasksByStatusGroup, statusFilter, workflowRows, taskChatActivity, attentionByTaskId]);
  const selectable = taskListRows.some(row => !row.id.startsWith('schedule:'));
  const onSelectable = inbox?.onSelectable;
  useEffect(() => { onSelectable?.(selectable); }, [onSelectable, selectable]);
  const laneCount = (lane: WorkflowQueueRow['status'], taskCount: number) =>
    (scoped ? 0 : taskCount) + (workflowRows?.filter(row => row.status === lane).length ?? 0);
  const getTaskListRowKey = useCallback((row: TaskListRow) => row.id, []);
  const {
    parentRef: taskListRef,
    virtualItems: virtualTaskRows,
    totalSize: taskListTotalSize,
    measureElement: measureTaskRow,
  } = useVirtualList({
    items: taskListRows,
    getItemKey: getTaskListRowKey,
    estimateSize: 54,
    overscan: 8,
    dynamicHeight: true,
    gap: 8,
  });

  // Keep short queues in normal document flow for keyboard navigation.
  const virtualized = !inbox || taskListRows.length > 60;
  const visibleRows = virtualized ? virtualTaskRows : taskListRows.map((item, index) => ({ index, item, start: 0, key: item.id }));
  const selectedQueueId = inbox && selection.kind !== 'tasks' ? null : selectedTaskId;
  const selectedTaskForError = useMemo(
    () => tasks.find((task) => task.id === selectedQueueId) ?? null,
    [selectedQueueId, tasks]
  );
  const selectedTaskForErrorScope = useMemo(
    () => selectedTaskForError ? retargetTaskForCurrentScope(selectedTaskForError) : null,
    [retargetTaskForCurrentScope, selectedTaskForError]
  );
  const activeTaskMergeRuntime = selectedTaskForError
    ? mergeWorkflowRuntimeByTaskId[selectedTaskForError.id] ?? null
    : null;
  const activeMergePresentation = selectedTaskForError
    ? resolveTaskMergeWorkflowPresentationState(
        activeTaskMergeRuntime,
        selectedTaskForError.merge_workflow_summary ?? null,
        selectedTaskForError.status
      )
    : null;
  const activeMergePhase = activeMergePresentation?.phase
    ?? null;
  const hasActiveMergeFailurePresentation = activeMergePhase === 'failed'
    || activeMergePhase === 'blocked'
    || activeMergePhase === 'partial'
    || activeMergePhase === 'merging';
  const isTaskErrorRelevantForSelection = (error: string | null | undefined): {
    isConfigurationError: boolean;
    isMergeRuntimeError: boolean;
  } => {
    if (!error) {
      return { isConfigurationError: false, isMergeRuntimeError: false };
    }
    const normalized = error.toLowerCase();
    const isConfigurationError = normalized.includes('worktree')
      || normalized.includes('base branch')
      || normalized.includes('task workspace')
      || normalized.includes('branch is still checked out');
    const isMergeRuntimeError = normalized.includes('merge')
      || normalized.includes('diverged')
      || normalized.includes('non-fast-forward')
      || normalized.includes('conflict')
      || normalized.includes('uncommitted changes');
    return { isConfigurationError, isMergeRuntimeError };
  };
  const taskErrorRelevance = taskError ? isTaskErrorRelevantForSelection(taskError) : null;
  const taskErrorMatchesSelection = Boolean(
    taskError
    && taskErrorRelevance
    && selectedTaskForError
    && (
      (taskErrorRelevance.isConfigurationError
        && selectedTaskForError.status !== 'Completed'
        && !selectedTaskForError.archived_at)
      || (taskErrorRelevance.isMergeRuntimeError
        && hasActiveMergeFailurePresentation
        && !selectedTaskForError.is_blocked)
    )
  );
  const taskErrorPresentation = useMemo(
    () =>
      taskError
        ? presentServiceError(taskError, {
            projectId: selectedTaskForErrorScope?.project_id ?? selectedProjectId,
          })
        : null,
    [selectedProjectId, selectedTaskForErrorScope?.project_id, taskError]
  );
  const resolvedTaskErrorPresentation = useMemo(
    () => taskErrorPresentation
      ? resolveDegradedErrorPresentation(
          taskErrorPresentation,
          (key, options) => String(t(key, options))
        )
      : null,
    [taskErrorPresentation, t]
  );
  const taskErrorActionLabel =
    taskErrorPresentation?.primaryAction === 'open_project_settings' ||
    taskErrorPresentation?.primaryAction === 'configure_git'
      ? t('projects.projectSettings', 'Project settings')
      : taskErrorPresentation?.primaryAction === 'repair_metadata'
        ? t('architect.planSelector.repairMetadata', 'Repair metadata')
      : t('common.retry', 'Retry');
  const handleTaskErrorAction = useCallback(() => {
    if (!taskErrorPresentation) return;
    const targetProjectId = selectedTaskForErrorScope?.project_id || selectedProjectId;
    if (
      (taskErrorPresentation.primaryAction === 'open_project_settings' ||
        taskErrorPresentation.primaryAction === 'configure_git') &&
      targetProjectId
    ) {
      setSelectedProject(targetProjectId);
      openProjectGitFlowModal(targetProjectId);
      return;
    }
    if (selectedTaskForError) {
      void activateTask(selectedTaskForError.id);
    }
  }, [
    activateTask,
    openProjectGitFlowModal,
    selectedProjectId,
    selectedTaskForError,
    selectedTaskForErrorScope?.project_id,
    setSelectedProject,
    taskErrorPresentation,
  ]);

  useEffect(() => {
    if (!taskError || !taskErrorPresentation || !resolvedTaskErrorPresentation) {
      lastErrorToastRef.current = null;
      return;
    }
    if (missingBaseBranchIssue?.message === taskError) {
      lastErrorToastRef.current = taskError;
      return;
    }
    if (!taskErrorMatchesSelection) {
      lastErrorToastRef.current = null;
      return;
    }
    const dedupeKey = `${selectedTaskForError?.id ?? 'no-task'}:${taskError}`;
    if (dedupeKey === lastErrorToastRef.current) return;

    lastErrorToastRef.current = dedupeKey;
    const nextStep = resolvedTaskErrorPresentation.nextStep
      ? `${t('errors.nextStep', 'Next step')}: ${resolvedTaskErrorPresentation.nextStep}`
      : null;
    const description = [resolvedTaskErrorPresentation.body, nextStep]
      .filter((value): value is string => Boolean(value?.trim()))
      .join('\n\n');
    const targetProjectId = selectedTaskForErrorScope?.project_id || selectedProjectId;
    const canOpenProjectSettings =
      (taskErrorPresentation.primaryAction === 'open_project_settings' ||
        taskErrorPresentation.primaryAction === 'configure_git') &&
      Boolean(targetProjectId);
    const canRepairMetadata =
      taskErrorPresentation.primaryAction === 'repair_metadata' &&
      selectedTaskForError?.task_source === 'architect' &&
      Boolean(selectedTaskForError.plan_id);
    const canRetry =
      !canOpenProjectSettings &&
      taskErrorPresentation.primaryAction === 'retry' &&
      Boolean(selectedTaskForError);
    const tone = taskErrorPresentation.severity === 'danger' ? 'error' : 'warning';
    const isResourcePressureError = isTooManyOpenFilesMessage(taskError);
    if (isResourcePressureError) {
      noteTooManyOpenFilesBackoff();
    }
    const notificationKey = isResourcePressureError
      ? getTooManyOpenFilesNotificationKey()
      : `implement-task-error:${selectedTaskForError?.id ?? 'no-task'}:${taskError}`;

    if (canOpenProjectSettings || canRetry || canRepairMetadata) {
      notify.actionRequired(resolvedTaskErrorPresentation.title, {
        notificationKey,
        tone,
        description,
        category: 'task_attention_required',
        actions: [
          {
            label: taskErrorActionLabel,
            variant: 'primary',
            onClick: async () => {
              if (canRepairMetadata && selectedTaskForError) {
                await repairArchitectPlanMetadata({
                  branchName:
                    selectedTaskForError.plan_storage_branch ||
                    selectedTaskForError.plan_target_branch ||
                    getGitFlowBaseBranch(),
                  planId: selectedTaskForError.plan_id,
                });
                await refreshFromPlan();
                return;
              }
              handleTaskErrorAction();
            },
          },
        ],
      });
      return;
    }

    const notifyOptions = {
      notificationKey,
      description,
      category: 'task_attention_required' as const,
    };
    if (taskErrorPresentation.severity === 'warning') {
      notify.warning(resolvedTaskErrorPresentation.title, notifyOptions);
      return;
    }

    notify.error(resolvedTaskErrorPresentation.title, notifyOptions);
  }, [
    activateTask,
    openProjectGitFlowModal,
    selectedProjectId,
    selectedTaskForError,
    selectedTaskForErrorScope?.project_id,
    setSelectedProject,
    t,
    taskError,
    taskErrorActionLabel,
    taskErrorPresentation,
    resolvedTaskErrorPresentation,
    handleTaskErrorAction,
    missingBaseBranchIssue?.message,
    refreshFromPlan,
    taskErrorMatchesSelection,
  ]);

  const launchLabel = t('agsdl.launch.title', 'Launch a blueprint', { ns: 'agsdl' });
  const openLaunch = () => {
    if (demoWorkflowJourney) setShowDemoLaunchDialog(true);
    else useArchitectLaunchStore.getState().open();
  };
  const launchButton = (
    <PanelHeaderIconButton
      icon="plus"
      onClick={openLaunch}
      disabled={taskExecutionDisabled}
      label={taskExecutionDisabled ? taskExecutionDisabledTitle : launchLabel}
      data-tour-id="implement-launch-system"
    />
  );
  const demoLaunchDialog = showDemoLaunchDialog && (
    <React.Suspense fallback={null}>
      <DemoBlueprintLaunchDialog
        projects={projectFilterOptions}
        currentProjectId={projectFilter}
        onClose={() => setShowDemoLaunchDialog(false)}
      />
    </React.Suspense>
  );

  const openPanelMenu = (event: React.MouseEvent<HTMLElement>) => {
    if (isSidebarTextInput(event.target)) return;
    event.preventDefault(); event.stopPropagation(); setPanelMenuPosition(sidebarMenuPosition(event));
  };
  const panelMenu = panelMenuPosition && <SidebarMenu position={panelMenuPosition} onClose={() => setPanelMenuPosition(null)} aria-label={t('implement.tasks', 'Tasks')} className="w-52">
        <button role="menuitem" type="button" disabled={taskExecutionDisabled}
          onClick={() => { setPanelMenuPosition(null); openLaunch(); }}
          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent disabled:opacity-50">
          <Icon name="plus" size={12} />{launchLabel}
        </button>
        <button role="menuitem" type="button" onClick={() => { setPanelMenuPosition(null); openProjectNavigator(); }} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent"><Icon name="settings" size={12} />{t('implement.manageProjects', 'Manage projects')}</button>
      </SidebarMenu>;

  const lanes = [
    ['in_progress', t('implement.queueInProgress', 'In progress'), laneCount('in_progress', taskLanes.in_progress.length), 'bg-sky-400'],
    ['completed', t('implement.queueCompleted', 'Completed'), laneCount('completed', taskLanes.completed.length), 'bg-emerald-500'],
    ['snoozed', t('agsdl.inbox.snoozedTasks', 'Snoozed', { ns: 'agsdl' }), laneCount('snoozed', snoozedTasks.length), 'bg-muted-foreground'],
    ['archives', t('implement.archives', 'Archives'), archivedTaskCount, 'bg-muted-foreground'],
  ] as const;
  const options = [
    ['cpu', t('implement.tasksWithoutInteraction', 'No action needed'), showWithoutInteraction, setImplementShowWithoutInteraction],
    ['lock', t('implement.blockedTasks', 'Blocked tasks'), showBlockedTasks, setImplementShowBlockedTasks],
  ] as const;
  const activeFilters = [...(inbox?.activeFilters ?? [])];
  const project = projectFilterOptions.find(item => item.id === projectFilter);
  if (project) activeFilters.unshift({ label: project.name, remove: () => setImplementProjectFilter(ALL_PROJECTS_FILTER) });
  for (const [lane, label] of lanes) {
    if (lane === 'archives') {
      if (!scoped && showArchived) activeFilters.push({ label, remove: () => setImplementShowArchived(false) });
    } else if (lane === statusFilter) activeFilters.push({ label, remove: () => setImplementStatusFilter('all') });
  }
  if (!scoped) {
    for (const [, label, checked, onChange] of options) {
      if (checked) activeFilters.push({ label, remove: () => onChange(false) });
    }
  }

  const resetFiltersButton = activeFilters.length > 0 && <button type="button"
    className="flex w-full items-center justify-center gap-1.5 rounded-md py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
    onClick={() => {
      inbox?.clearFilters();
      useViewFilterStore.getState().resetImplementFilters();
      filterTriggerRef.current?.focus();
    }}>
    <Icon name="funnel-x" size={14} />{t('agsdl.inbox.clearFilters', { ns: 'agsdl' })}
  </button>;

  const closeFiltersOnEscape = (event: React.KeyboardEvent) => {
    if (!isFilterPanelOpen || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    setIsFilterPanelOpen(false);
    filterTriggerRef.current?.focus();
  };

  if (isWorkspaceMissing && !inbox) {
    return (
      <aside
        className={cn('flex h-full w-full flex-col border-r border-border bg-card', className)}
        data-tour-id="operate-executions"
        onContextMenu={openPanelMenu}
      >
        {panelMenu}
        {demoLaunchDialog}
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
          <h1 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Icon name="list-todo" size={16} className="text-primary" />
            {t('implement.tasks', 'Tasks')}
          </h1>
          {launchButton}
        </div>
        <div className="flex flex-1 items-center justify-center">
          <ProjectWorkspaceEmptyState
            stateKind={workspaceState.kind}
            variant="secondary"
            panelKind="tasks"
          />
        </div>
      </aside>
    );
  }

  return (
    <aside
      className={cn('h-full w-full bg-card border-r border-border flex flex-col', className)}
      data-tour-id="operate-executions"
      onContextMenu={openPanelMenu}
    >
      {panelMenu}
      <div className="h-12 shrink-0 border-b border-border flex items-center justify-between gap-2 px-4"
        onKeyDown={event => {
          if (isSearchOpen && event.key === 'Escape') { setSearchQuery(''); setIsSearchOpen(false); }
        }}>
        {isSearchOpen ? (
          <SearchBar
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder={t('implement.searchTasks', 'Search tasks...')}
            className="h-8 min-w-0 flex-1 rounded-md py-1 focus-within:border-border focus-within:ring-0"
            showClear={false}
            inputAutoFocus
            data-tour-id="implement-task-search"
          />
        ) : (
          <div className="flex min-w-0 items-center gap-2">
          <h1 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <Icon name="list-todo" size={16} className="text-primary" />
            {t('implement.tasks', 'Tasks')}
          </h1>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1">
          <PanelHeaderIconButton
            icon={isSearchOpen ? 'x' : 'search'}
            label={isSearchOpen
              ? t('common.close', 'Close')
              : t('implement.searchTasks', 'Search tasks...')}
            pressed={isSearchOpen}
            className={isSearchOpen ? 'h-8 w-8' : undefined}
            onClick={() => {
              if (isSearchOpen) setSearchQuery('');
              else setIsFilterPanelOpen(false);
              setIsSearchOpen((current) => !current);
            }}
            data-tour-id="implement-search-toggle"
          />
          {!isSearchOpen && (
            <>
          {inbox?.tools}
          {launchButton}
          <PanelHeaderIconButton
            ref={filterTriggerRef}
            icon="list-filter"
            label={t('implement.taskFilters', 'Task filters')}
            className={cn(
              (isFilterPanelOpen || activeFilters.length > 0) && 'bg-accent text-foreground'
            )}
            onClick={() => setIsFilterPanelOpen(open => !open)}
            onKeyDown={closeFiltersOnEscape}
            aria-expanded={isFilterPanelOpen}
            aria-controls={isFilterPanelOpen ? filterPanelId : undefined}
            data-tour-id="implement-task-filters"
          />
            </>
          )}
        </div>
      </div>

      {isFilterPanelOpen && (
        <section
          id={filterPanelId}
          aria-label={t('implement.taskFilters', 'Task filters')}
          className="max-h-[65%] shrink-0 space-y-2 overflow-y-auto border-b border-border p-2"
          onKeyDown={closeFiltersOnEscape}
        >
          <div className="rounded-lg border border-border bg-background/50 p-0.5">
            <TaskProjectFilter
              projects={projectFilterOptions}
              selectedProjectId={projectFilter === ALL_PROJECTS_FILTER ? null : projectFilter}
              totalTaskCount={totalActiveTaskCount + (projectCounts ? [...projectCounts.values()].reduce((a, b) => a + b, 0) : 0)}
              onSelect={(projectId) => {
                inbox?.onProjectChange();
                setImplementProjectFilter(projectId || ALL_PROJECTS_FILTER);
              }}
            />
            {inbox?.filters}
          </div>
          <div
            className="grid grid-cols-2 gap-1"
            aria-label={t('implement.taskStatusSummary', 'Task status summary')}
          >
            {lanes.map(([filter, label, count, dotClassName]) => {
              if (filter === 'archives' && scoped) return null;
              const isActive = filter === 'archives' ? showArchived : statusFilter === filter;
              return (
                <button
                  key={filter}
                  type="button"
                  onClick={() => {
                    if (filter === 'archives') setImplementShowArchived(!showArchived);
                    else setImplementStatusFilter(isActive ? 'all' : filter);
                  }}
                  aria-pressed={isActive}
                  title={label}
                  className={cn(
                    'flex min-h-7 min-w-0 items-center gap-1.5 rounded-md border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50',
                    isActive
                      ? 'border-primary/40 bg-primary/10 text-foreground'
                      : 'border-transparent text-foreground hover:bg-accent'
                  )}
                >
                  <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dotClassName)} />
                  <span className="min-w-0 flex-1 break-words text-xs leading-tight">{label}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
                </button>
              );
            })}
          </div>
          {!scoped && <div className="border-t border-border pt-1">
            {options.map(([icon, label, checked, onChange]) => (
              <button
                key={icon}
                role="checkbox"
                aria-checked={checked}
                type="button"
                onClick={(event) => { onChange(!checked); event.currentTarget.focus(); }}
                className="flex min-h-7 w-full items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-accent"
              >
                <Icon name={icon} size={14} className="text-muted-foreground" />
                <span className="flex-1">{label}</span>
                <Icon name={checked ? 'check-square' : 'square'} size={14} className={checked ? 'text-primary' : 'text-muted-foreground'} />
              </button>
            ))}
          </div>}
          {resetFiltersButton}
        </section>
      )}
      {!isFilterPanelOpen && activeFilters.length > 0 && <div className="flex max-h-[25%] shrink-0 flex-wrap gap-1 overflow-y-auto px-2 pb-1 pt-2">
        {activeFilters.map(({ label, description, remove }, index) => {
          const title = t('agsdl.inbox.removeFilter', { ns: 'agsdl', filter: description ?? label });
          return <button key={index} type="button" title={title} aria-label={title}
            onClick={() => { remove(); filterTriggerRef.current?.focus(); }}
            className="inline-flex min-h-6 max-w-full items-center gap-1.5 rounded-md bg-primary/10 px-2 text-[11px] font-medium text-foreground hover:bg-primary/20 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
            <span className="truncate">{label}</span><Icon name="x" size={12} className="shrink-0" />
          </button>;
        })}
      </div>}
      {inbox?.summary}

      {executionGraphTask && (
        <React.Suspense fallback={null}>
          <TaskExecutionGraphDialog
            task={executionGraphTask}
            onClose={() => setExecutionGraphTask(null)}
          />
        </React.Suspense>
      )}

      {demoLaunchDialog}

      <div ref={taskListRef} className="operate-scroll min-h-0 flex-1 overflow-y-auto">
        {taskListRows.length === 0 && (inbox?.empty ? <>
          {inbox.empty}
          {!isFilterPanelOpen && !searchQuery && resetFiltersButton}
        </> :
          <div className="flex h-full flex-col items-center justify-center px-2 text-center">
            <Icon
              name={searchQuery.trim() ? 'search' : 'check-circle'}
              size={32}
              className="text-muted-foreground/50 mb-3"
            />
            <p className="text-sm text-muted-foreground">
              {searchQuery.trim()
                ? t('implement.noSearchResults', 'No task matches this search.')
                : projectFilter === ALL_PROJECTS_FILTER && statusFilter === 'all'
                ? t('implement.noTasks', 'No tasks yet')
                : t('implement.noTasksForFilter', 'No task matches this filter.')}
            </p>
          </div>
        )}

        {taskListRows.length > 0 && (
          <div className="p-2">
            <div className={virtualized ? "relative" : "space-y-2"} style={virtualized ? { height: taskListTotalSize } : undefined}>
              {visibleRows.map((virtualRow) => {
                const row = virtualRow.item;
                return (
                  <div
                    key={virtualRow.key}
                    ref={virtualized ? measureTaskRow : undefined}
                    data-index={virtualRow.index}
                    className={virtualized ? "absolute left-0 top-0 w-full" : undefined}
                    style={virtualized ? { transform: `translateY(${virtualRow.start}px)` } : undefined}
                  >
                    {'content' in row ? row.content : <MemoizedTaskItem
                      task={row.task}
                      mergeWorkflowRuntime={mergeWorkflowRuntimeByTaskId[row.task.id] ?? null}
                      multiRepoPresentation={demoWorkflowJourney ? null : row.multiRepoPresentation}
                      attention={attentionByTaskId.get(row.task.id)}
                      hasResolvedUserRequest={resolvedWaitTaskIds.has(row.task.id)}
                      isSelected={selectedQueueId === row.task.id}
                      project={getProjectById(row.task.project_id) ?? null}
                      activityAt={row.activityAt}
                      snoozedUntil={snoozedIds.has(row.task.id) ? snoozedUntilByTaskId?.[row.task.id] : undefined}
                      onSnooze={until => setImplementTaskSnooze(row.task.id, until)}
                      snoozeShortcutMinutes={snoozeShortcutMinutes}
                      onChangeSnoozeShortcut={setImplementSnoozeShortcut}
                      planLabel={getTaskPlanLabel(row.task)}
                      isAssistantRunning={runningTaskIds.has(row.task.id)}
                      onSelect={() => {
                        if (inbox) openClassicTasks();
                        const before = operateSelectionSnapshot();
                        const attention = attentionByTaskId.get(row.task.id);
                        void activateTask(row.task.id).then(async () => {
                          if (attention?.conversationId && before === operateSelectionSnapshot() &&
                            useAppStore.getState().mode === 'Implement' &&
                            useAppStore.getState().selectedTaskId === row.task.id) {
                            await selectConversation(attention.conversationId);
                          }
                        });
                      }}
                      actions={buildTaskActions(row.task)}
                      onAction={(action) => void handleTaskAction(row.task, action)}
                    />}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {diagnostic && (
        <React.Suspense fallback={null}>
          <WorktreeDiagnosticsDialog
            entries={diagnostic.entries}
            repairDisabled={taskMutationDisabled || runningTaskIds.has(diagnostic.task.id) || tasks.some((task) => task.id === diagnostic.task.id && (task.status === 'InProgress' || task.status === 'AwaitingResponse')) || Boolean(diagnostic.task.archived_at)}
            onClose={() => setDiagnostic(null)}
          />
        </React.Suspense>
      )}
      {renameTarget && (
        <React.Suspense fallback={null}>
          <ConfirmPromptModal
            isOpen
            title={t('implement.renameTaskTitle', 'Rename task')}
            description={t('implement.renameTaskDescription', 'Choose a new title for this task.')}
            confirmLabel={t('common.rename', 'Rename')}
            cancelLabel={t('common.cancel', 'Cancel')}
            initialValue={renameTarget.title}
            inputPlaceholder={t('implement.taskTitle', 'Task title')}
            requireInput
            isSubmitting={pendingTaskId === renameTarget.id}
            onCancel={() => {
              if (!pendingTaskId) {
                setRenameTarget(null);
              }
            }}
            onConfirm={(value) => {
              void (async () => {
                setPendingTaskId(renameTarget.id);
                try {
                  await renameTask(renameTarget.id, value || '');
                  setRenameTarget(null);
                } catch (error) {
                  notify.error(toServiceError(error).message);
                } finally {
                  setPendingTaskId((current) => (current === renameTarget.id ? null : current));
                }
              })();
            }}
          />
        </React.Suspense>
      )}

      {confirmTarget && (
        <React.Suspense fallback={null}>
          <ConfirmPromptModal
            isOpen
            title={
              confirmTarget.action === 'archive'
                ? t('implement.archiveTaskTitle', 'Archive task')
                : t('implement.deleteTaskTitle', 'Delete task')
            }
            description={
              confirmTarget.action === 'archive'
                ? t(
                  'implement.archiveTaskDescription',
                  'Archive this task and keep its conversation history. Macro will remove a clean worktree and preserve it if cleanup needs attention.'
                )
                : t(
                  'implement.deleteTaskDescription',
                  'Delete this standalone feature, discard local changes, remove its worktree and local branch, and delete its conversation.'
                )
            }
            confirmLabel={
              confirmTarget.action === 'archive'
                ? t('common.archive', 'Archive')
                : t('common.delete', 'Delete')
            }
            cancelLabel={t('common.cancel', 'Cancel')}
            confirmVariant={confirmTarget.action === 'delete' ? 'error' : 'primary'}
            isSubmitting={pendingTaskId === confirmTarget.task.id}
            onCancel={() => {
              if (!pendingTaskId) {
                setConfirmTarget(null);
              }
            }}
            onConfirm={() => {
              void (async () => {
                setPendingTaskId(confirmTarget.task.id);
                try {
                  if (confirmTarget.action === 'archive') {
                    await archiveTask(confirmTarget.task.id);
                    const pendingCleanup = useTaskStore.getState()
                      .archivedTaskCleanupByTaskId[confirmTarget.task.id];
                    if (pendingCleanup) {
                      showArchivedCleanupNotification(pendingCleanup);
                    }
                  } else {
                    await deleteTask(confirmTarget.task.id);
                  }
                  setConfirmTarget(null);
                } finally {
                  setPendingTaskId((current) => (
                    current === confirmTarget.task.id ? null : current
                  ));
                }
              })();
            }}
          />
        </React.Suspense>
      )}
    </aside>
  );
};

export const TaskQueue = React.memo(TaskQueueBase);

export default TaskQueue;
