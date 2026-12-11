import { afterEach,beforeEach,describe,expect,it,mock,spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot,type Root } from 'react-dom/client';
import {
DEFAULT_IMPLEMENT_VIEW_FILTERS,
} from '../../services/viewFilterPreferences';
import type { useAppStore as UseAppStoreHook } from '../../stores/useAppStore';
import type { useChatStore as UseChatStoreHook } from '../../stores/useChatStore';
import type { useTaskStore as UseTaskStoreHook } from '../../stores/useTaskStore';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import {
createTranslationMock,
installReactI18nextMock,
} from '../../test-utils/reactI18nextMock';
import { installTauriRuntimeMock,removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import type { ProjectGitFlowSettings,TaskStatus } from '../../types';

let useAppStore!: typeof UseAppStoreHook;
let useChatStore!: typeof UseChatStoreHook;
let useTaskStore!: typeof UseTaskStoreHook;
let TaskQueueComponent!: typeof import('./TaskQueue').TaskQueue;
let importCounter = 0;
let virtualListRowKeys: Array<Array<string | number>> = [];
let taskQueueAppSettings = new Map<string, string>();
let notifyMock!: {
  info: ReturnType<typeof mock>;
  success: ReturnType<typeof mock>;
  warning: ReturnType<typeof mock>;
  error: ReturnType<typeof mock>;
  actionRequired: ReturnType<typeof mock>;
  dismiss: ReturnType<typeof mock>;
};

import { createInstance } from 'i18next';
import fr from '../../i18n/locales/fr.json';
import frAgsdl from '../../i18n/locales/segments/agsdl-fr.json';
import enImplement from '../../i18n/locales/segments/implement-en.json';
import frImplement from '../../i18n/locales/segments/implement-fr.json';
const frenchTranslator = createInstance();
await frenchTranslator.init({ showSupportNotice: false, lng: 'fr', resources: { fr: { translation: { ...fr, implement: frImplement } } } });
frenchTranslator.addResourceBundle('fr', 'agsdl', { agsdl: frAgsdl });
const openProjectInExternalApp = mock(async (_params: { targetPath: string; action: string }) => undefined);
let frenchFinalization = false;
let frenchTaskErrors = false;

const translationMock = createTranslationMock({
  'errors.degraded.worktree.checkedOut.title': 'Macro could not prepare the task workspace',
  'errors.degraded.worktree.checkedOut.body':
    'The branch needed for this task is still open in the main repository with local changes.',
  'errors.degraded.worktree.checkedOut.nextStep':
    'Commit, stash, or discard those local changes, then retry the task.',
  'errors.degraded.worktree.missingBase.title': 'Macro could not find the base branch',
  'errors.degraded.worktree.missingBase.body':
    'This task needs a base branch before its worktree can be created.',
  'errors.degraded.worktree.missingBase.nextStep':
    'Create the branch or update the project Git workflow settings, then retry.',
});

const originalTranslate = translationMock.t;
translationMock.t = (key, fallbackOrOptions, maybeOptions) => {
  if ((frenchFinalization && key === 'architect.finalizationTaskTitle') ||
    (frenchTaskErrors && key.startsWith('implement.errors.'))) {
    const options = typeof fallbackOrOptions === 'object' ? fallbackOrOptions : maybeOptions;
    return frenchTranslator.t(key, { ...options });
  }
  if (key.startsWith('implement.errors.') && typeof fallbackOrOptions === 'object') {
    const leaf = key.slice('implement.errors.'.length) as keyof typeof enImplement.errors;
    return originalTranslate(key, enImplement.errors[leaf] ?? fallbackOrOptions.defaultValue ?? key, fallbackOrOptions);
  }
  return originalTranslate(key, fallbackOrOptions, maybeOptions);
};

const createNotifyMock = () => ({
  info: mock(() => 'toast-info'),
  success: mock(() => 'toast-success'),
  warning: mock(() => 'toast-warning'),
  error: mock(() => 'toast-error'),
  actionRequired: mock(() => 'toast-action-required'),
  dismiss: mock(() => undefined),
});

const registerVirtualListMock = () => {
  mock.module('../../hooks/useVirtualList', () => ({
    useVirtualList: ({
      items,
      getItemKey,
    }: {
      items: unknown[];
      getItemKey?: (item: unknown, index: number) => string | number;
    }) => {
      const rowKeys = items.map((item, index) =>
        getItemKey ? getItemKey(item, index) : index
      );
      virtualListRowKeys.push(rowKeys);
      return {
      parentRef: { current: null },
      virtualItems: items.map((item, index) => ({
        index,
        key: rowKeys[index] ?? index,
        size: 112,
        start: index * 120,
        item,
      })),
      totalSize: items.length * 120,
      scrollToIndex: () => undefined,
      scrollToEnd: () => undefined,
      measureElement: () => undefined,
      };
    },
    useVirtualMessages: (messages: unknown[]) => ({
      parentRef: { current: null },
      virtualItems: messages.map((item, index) => ({
        index,
        key: index,
        size: 112,
        start: index * 120,
        item,
      })),
      totalSize: messages.length * 120,
      scrollToIndex: () => undefined,
      scrollToEnd: () => undefined,
      measureElement: () => undefined,
    }),
  }));
};

const loadTaskQueueModules = async () => {
  importCounter += 1;
  mock.restore();
  virtualListRowKeys = [];
  notifyMock = createNotifyMock();
  installReactI18nextMock(translationMock);
  openProjectInExternalApp.mockReset();
  openProjectInExternalApp.mockResolvedValue(undefined);
  mock.module('../../services/projectOpeners', () => ({ openProjectInExternalApp }));
  mock.module('../agsdl/useAgsdlTranslation', () => ({
    useAgsdlTranslation: () => ({ t: frenchTranslator.getFixedT('fr', 'agsdl'), i18n: frenchTranslator }),
  }));
  registerVirtualListMock();
  mock.module('../ui/toastService', () => ({
    notify: notifyMock,
  }));

  const appStoreModule = await import(
    `../../stores/useAppStore.ts?task-queue-app-store-test=${importCounter}`
  );
  mock.module('../../stores/useAppStore', () => ({
    ...appStoreModule,
  }));

  const chatStoreModule = await import(
    `../../stores/useChatStore.ts?task-queue-chat-store-test=${importCounter}`
  );
  mock.module('../../stores/useChatStore', () => ({
    ...chatStoreModule,
  }));

  const architectGitFlowServiceModule = await import(
    `../../services/architectGitFlowService.ts?task-queue-git-flow-service-test=${importCounter}`
  );
  mock.module('../../services/architectGitFlowService', () => ({
    ...architectGitFlowServiceModule,
  }));
  mock.module('../../services/architectGitFlowService.ts', () => ({
    ...architectGitFlowServiceModule,
  }));

  const taskStoreModule = await import(
    `../../stores/useTaskStore.ts?task-queue-task-store-test=${importCounter}`
  );
  mock.module('../../stores/useTaskStore', () => ({
    ...taskStoreModule,
  }));

  ({ TaskQueue: TaskQueueComponent } = await import(`./TaskQueue.tsx?task-queue-test=${importCounter}`));
  ({ useAppStore } = appStoreModule);
  ({ useChatStore } = chatStoreModule);
  ({ useTaskStore } = taskStoreModule);
};

const flushRender = async () => {
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
  await Promise.resolve();
};

const waitForCreateDialog = async () => {
  // The first lazy dialog can still be suspended after ten animation frames.
  // Wait for the rendered dialog, with a bounded timeout that diagnoses failure.
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    if (dialog) return dialog;
    await act(async () => {
      await flushRender();
    });
  }
  throw new Error('Task dialog did not render within 2 seconds');
};

const makeProject = (
  id: string,
  path: string,
  name: string,
  gitFlowSettings?: ProjectGitFlowSettings,
) => ({
  id,
  name,
  mountName: id,
  path,
  created_at: '2026-04-14T00:00:00.000Z',
  status: 'active' as const,
  gitFlowSettings,
  metadata: {
    description: '',
    tags: [],
    team_members: [],
    api_contracts: [],
    dependencies: [],
  },
});

const makeTask = (
  id: string,
  status: TaskStatus,
  overrides: Record<string, unknown> = {}
) => ({
  id,
  title: `Task ${id}`,
  description: `Description for ${id}`,
  status,
  task_source: 'standalone' as const,
  draft: false,
  archived_at: null,
  archive_reason: null,
  merged_at: null,
  project_id: 'project-1',
  project_ids: ['project-1'],
  assigned_branch: `feature/${id}`,
  branch_name: `feature/${id}`,
  branch_id: null,
  branch_task_index: 0,
  sequence_index: 0,
  execution_targets: [
    {
      projectId: 'project-1',
      branchName: `feature/${id}`,
      worktreeKey: `project-1::feature/${id}`,
    },
  ],
  blocked_by: [],
  blocked_by_task_ids: [],
  dependencies: [],
  is_blocked: false,
  is_ready: status !== 'Completed' && status !== 'Failed' && status !== 'Blocked',
  needs_revalidation: false,
  plan_id: '',
  plan_title: null,
  plan_status: null,
  plan_target_branch: null,
  plan_target_branches_by_project_id: null,
  has_mixed_target_branches: false,
  standalone_kind: 'legacy' as const,
  base_branch: 'develop',
  feature_slug: id,
  conversation_id: `conversation-${id}`,
  ...overrides,
});

describe('TaskQueue', () => {
  let initialAppState: ReturnType<typeof useAppStore.getState> | null = null;
  let initialChatState: ReturnType<typeof useChatStore.getState> | null = null;
  let initialTaskState: ReturnType<typeof useTaskStore.getState> | null = null;
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  const seedStores = (
    taskStatus: TaskStatus,
    options?: {
      isStreaming?: boolean;
      runtimePhase?: 'preparing' | 'streaming';
      compactionPhase?:
        | 'compacting'
        | 'safety_compacting'
        | 'model_switch_compacting'
        | 'recovering_overflow'
        | 'compacted';
      compactionConversationId?: string;
      conversationTaskId?: string | null;
    }
  ) => {
    seedTasks([makeTask('task-1', taskStatus, {
      title: 'Render task status indicator',
      description: 'Check the status marker',
      task_source: 'architect',
      plan_id: 'plan-1',
      plan_title: 'Plan One',
    })], options);
  };

  const seedTasks = (
    tasks: Array<Record<string, unknown>>,
    options?: {
      isStreaming?: boolean;
      runtimePhase?: 'preparing' | 'streaming';
      compactionPhase?:
        | 'compacting'
        | 'safety_compacting'
        | 'model_switch_compacting'
        | 'recovering_overflow'
        | 'compacted';
      compactionConversationId?: string;
      conversationTaskId?: string | null;
    }
  ) => {
    const runtimePhase = options?.runtimePhase ?? (options?.isStreaming ? 'streaming' : null);
    const conversationRuntimeById = runtimePhase
      ? {
          'conversation-1': {
            phase: runtimePhase,
            sessionId: 'session-1',
            assistantMessageId: 'assistant-1',
            abortController: null,
            lastError: null,
          },
        }
      : {};

    useAppStore.setState({
      ...useAppStore.getState(),
      selectedGroupId: 'group-1',
      selectedProjectId: null,
      selectedTaskId: 'task-1',
      projectGroups: [
        {
          id: 'group-1',
          name: 'Project Group',
          isOpen: true,
          projects: [makeProject('project-1', '/tmp/project-1', 'Project One')],
        },
      ],
    });

    useTaskStore.setState({
      ...useTaskStore.getState(),
      tasks: tasks as never,
      planSummaries: [],
      hasStandaloneTasks: false,
      publishedStandaloneTasks: {},
      taskCommandRuns: {},
      missingBaseBranchIssue: null,
      lastError: null,
    });

    useChatStore.setState({
      ...useChatStore.getState(),
      conversations: [
        {
          id: 'conversation-1',
          task_id:
            options?.conversationTaskId === undefined
              ? 'task-1'
              : options.conversationTaskId,
        },
      ] as never,
      conversationRuntimeById: conversationRuntimeById as never,
      conversationCompactionStatusById: options?.compactionPhase
        ? ({
            [options.compactionConversationId ?? 'conversation-1']: {
              phase: options.compactionPhase,
            },
          } as never)
        : {},
      isStreaming: runtimePhase === 'streaming',
      selectedConversationId: 'conversation-1',
    });

  };

  const getLastVirtualListKeys = () =>
    virtualListRowKeys[virtualListRowKeys.length - 1] ?? [];

  const getSectionSummaries = () =>
    Array.from(document.body.querySelectorAll('h2')).map((heading) => ({
      title: heading.textContent?.trim(),
      count: heading.parentElement?.querySelector('span')?.textContent?.trim(),
    }));

  const getTaskCard = () =>
    document.body.querySelector('[role="button"][tabindex="0"]');

  const getTaskCardProgressLabel = () =>
    document.body.querySelector('[data-task-card-progress-label="true"]');

  const getTaskCardDetails = () => {
    const id = getTaskCard()?.getAttribute('aria-describedby');
    return id ? document.getElementById(id)?.textContent?.trim() : undefined;
  };

  const getTaskCardProject = () => getTaskCard()?.querySelector('[data-task-card-project]')?.textContent?.trim();

  beforeEach(async () => {
    frenchFinalization = false;
    frenchTaskErrors = false;
    useViewFilterStore.setState({
      // Existing status and activity cases explicitly include background tasks.
      implement: { ...DEFAULT_IMPLEMENT_VIEW_FILTERS, showWithoutInteraction: true },
      isHydrated: true,
    });
    taskQueueAppSettings = new Map<string, string>();
    installTauriRuntimeMock(mock(async (command, payload) => {
      const key = String(payload?.key ?? '');
      if (command === 'db_get_app_setting') {
        const value = taskQueueAppSettings.get(key);
        return value === undefined
          ? null
          : { key, value_json: value, updated_at: '2026-08-30T00:00:00Z' };
      }
      if (command === 'db_set_app_setting') {
        const valueJson = String(payload?.valueJson ?? '');
        taskQueueAppSettings.set(key, valueJson);
        return { key, value_json: valueJson, updated_at: '2026-08-30T00:00:00Z' };
      }
      if (command === 'db_compare_and_swap_app_setting') {
        const expectedValueJson = payload?.expectedValueJson ?? null;
        if ((taskQueueAppSettings.get(key) ?? null) !== expectedValueJson) return { applied: false };
        taskQueueAppSettings.set(key, String(payload?.valueJson ?? ''));
        return { applied: true };
      }
      return undefined;
    }));
    await loadTaskQueueModules();
    initialAppState = useAppStore.getState();
    initialChatState = useChatStore.getState();
    initialTaskState = useTaskStore.getState();
    container = document.createElement('div');
    container.style.height = '900px';
    container.style.width = '480px';
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await flushRender();
    });
    container?.remove();
    container = null;
    root = null;
    if (initialAppState) {
      useAppStore.setState(initialAppState, true);
    }
    if (initialChatState) {
      useChatStore.setState(initialChatState, true);
    }
    if (initialTaskState) {
      useTaskStore.setState(initialTaskState, true);
    }
    removeTauriRuntimeMock();
    mock.restore();
  });

  const openReviewAction = async () => {
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[title="Task actions"]')?.click();
      await flushRender();
    });
    return Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((button) => button.textContent === 'Start review');
  };

  it('opens the clicked task actions without activating it and offers panel actions on the background', async () => {
    seedTasks([makeTask('task-1', 'InProgress'), makeTask('task-2', 'Pending', { title: 'Other task' })]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    const card = [...document.querySelectorAll<HTMLElement>('[data-tour-id="implement-task-card"]')].find(item => item.textContent?.includes('Other task'))!;
    expect(Array.from(card.querySelectorAll('button'), button => button.title)).toEqual(['Task actions']);
    const event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 140 });
    await act(async () => { card.dispatchEvent(event); await flushRender(); });
    expect(event.defaultPrevented).toBe(true);
    expect(useAppStore.getState().selectedTaskId).toBe('task-1');
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
    const contextActions = document.querySelector('[role="menu"]')!.textContent;
    expect(contextActions).not.toMatch(/Project settings|Paramètres du projet/);
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(useAppStore.getState().selectedTaskId).toBe('task-1');
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await flushRender(); });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    const menuButton = card.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    await act(async () => { menuButton.click(); await flushRender(); });
    expect(menuButton.getAttribute('aria-expanded')).toBe('true');
    expect(useAppStore.getState().selectedTaskId).toBe('task-1');
    expect(document.querySelector('[role="menu"]')!.textContent).toBe(contextActions);
    await act(async () => { container!.querySelector('aside')!.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })); await flushRender(); });
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('Manage projects');
    expect(document.querySelector('[role="menu"]')?.textContent).not.toBe(contextActions);
  });

  it('opens a task workflow from its context menu without activating the task or changing mode', async () => {
    seedTasks([makeTask('task-1', 'Pending'), makeTask('task-2', 'Pending', { title: 'Another task' })]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    const card = [...document.querySelectorAll<HTMLElement>('[data-tour-id="implement-task-card"]')].find(card => card.textContent?.includes('Another task'))!;
    await act(async () => { card.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })); await flushRender(); });
    const action = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === 'View workflow')!;
    expect(action).toBeDefined();
    await act(async () => { action.click(); await import('./TaskExecutionGraphDialog'); await flushRender(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Workflow execution');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Another task');
    expect(useAppStore.getState().selectedTaskId).toBe('task-1');
    expect(useAppStore.getState().mode).toBe('Implement');
    await act(async () => { document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!.click(); await flushRender(); });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('opens the captured workflow of a native task in Operate without a dialog', async () => {
    const { inspectionFixture030, monitorFixture030 } = await import('../../services/agsdl/runInspection030.testSupport');
    const { openWorkflowRun030, workflowRunTargetSnapshot030 } = await import('../../services/workflowAgentTasks');
    const graphService = await import('../../services/taskExecutionGraph');
    const fixture = inspectionFixture030();
    const load = spyOn(graphService, 'loadTaskExecutionGraph').mockResolvedValue({
      title: 'Captured workflow', source: fixture.capture.authoredSource, snapshot: fixture.capture,
      access030: { access: monitorFixture030(fixture) }, taskPaths: {}, selectedPath: '',
    });
    const nativeTask = makeTask('native-task', 'Pending', {
      title: 'Native task', task_source: 'agsdl', workflow_execution: {
        systemStartId: fixture.capture.systemStartId, source: fixture.capture.source, state: 'failed',
        runAttention: { state: 'failed', activationIds: [] },
      },
    });
    seedTasks([nativeTask]);
    try {
      const { default: TaskExecutionGraphDialog } = await import('./TaskExecutionGraphDialog');
      const close = mock(() => {});
      await act(async () => {
        root?.render(<TaskExecutionGraphDialog task={useTaskStore.getState().tasks[0]} onClose={close} />);
        await flushRender();
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(workflowRunTargetSnapshot030()?.scope).toEqual({ systemStartId: fixture.capture.systemStartId, source: fixture.capture.source });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => openWorkflowRun030(null));
      load.mockRestore();
    }
  });

  it.each(['exception', 'service'] as const)('reports a rejected rename from a %s error, clears pending state and keeps the dialog available for retry', async kind => {
    seedTasks([makeTask('task-1', 'Pending')]);
    useTaskStore.setState({ renameTask: mock(async () => { throw kind === 'exception' ? new Error('Rename persistence failed') : { code: 'io', message: 'Rename persistence failed' }; }) });
    await openReviewAction();
    const rename = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === 'Rename')!;
    await act(async () => { rename.click(); await import('../ui/ConfirmPromptModal'); await flushRender(); });
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === 'Rename')!;
    expect(confirm).toBeDefined();
    await act(async () => { confirm.click(); await flushRender(); });
    expect(notifyMock.error).toHaveBeenCalledWith('Rename persistence failed');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(confirm.disabled).toBe(false);
  });

  it.each(['InProgress', 'AwaitingResponse'] as const)('enters review from %s without sending a message', async (status) => {
    seedTasks([makeTask('task-1', status, { conversation_id: 'conversation-1' })]);
    const setTaskStatus = mock(async (taskId: string, nextStatus: TaskStatus) => {
      useTaskStore.setState({ tasks: useTaskStore.getState().tasks.map((task) => task.id === taskId ? { ...task, status: nextStatus } : task) });
    });
    const sendMessage = mock(async () => { throw new Error('Review action must not send a message'); });
    useTaskStore.setState({ setTaskStatus });
    useChatStore.setState({ sendMessage });
    const action = await openReviewAction();
    expect(action?.disabled).toBe(false);
    await act(async () => { action?.click(); await flushRender(); });
    expect(setTaskStatus).toHaveBeenCalledWith('task-1', 'InReview');
    expect(useTaskStore.getState().getTaskById('task-1')?.status).toBe('InReview');
    expect(sendMessage).not.toHaveBeenCalled();
    expect(notifyMock.info).toHaveBeenCalledWith('Task is in review. Send your next message in its conversation to start the reviewer.');
  });

  it.each(['silent', 'throw'] as const)('reports a %s review transition failure', async (failure) => {
    seedTasks([makeTask('task-1', 'InProgress')]);
    useTaskStore.setState({ startReview: mock(async () => {
      if (failure === 'throw') throw { code: 'io', message: 'Review persistence failed' };
      useTaskStore.setState({ lastError: 'Review persistence failed' });
    }) });
    const action = await openReviewAction();
    await act(async () => { action?.click(); await flushRender(); });
    expect(notifyMock.error).toHaveBeenCalledWith('Review persistence failed');
    expect(notifyMock.info).not.toHaveBeenCalled();
    expect(useTaskStore.getState().getTaskById('task-1')?.status).toBe('InProgress');
  });

  it.each(['preparing', 'streaming', 'compacting', 'approval', 'restored'] as const)('blocks review during %s', async (busy) => {
    seedTasks([makeTask('task-1', 'InProgress', { conversation_id: 'conversation-1' })],
      busy === 'preparing' || busy === 'streaming' ? { runtimePhase: busy }
        : busy === 'compacting' ? { compactionPhase: 'compacting' } : undefined);
    const startReview = mock(async () => undefined);
    useTaskStore.setState({ startReview });
    if (busy === 'approval' || busy === 'restored') {
      useChatStore.setState({ pendingToolApprovalByConversationId: { 'conversation-1': {
        recoveryState: busy === 'restored' ? 'interrupted' : undefined,
      } } as never });
    }
    const action = await openReviewAction();
    expect(action?.disabled).toBe(true);
    await act(async () => { action?.click(); await flushRender(); });
    expect(startReview).not.toHaveBeenCalled();
  });

  it.each(['Pending', 'InReview', 'Completed', 'Failed', 'Blocked'] as const)('does not offer review for %s', async (status) => {
    seedTasks([makeTask('task-1', status)]);
    expect(await openReviewAction()).toBeUndefined();
  });

  it.each(['archived', 'draft', 'blocked', 'no-capability'] as const)('respects review availability for %s', async (condition) => {
    useViewFilterStore.getState().setImplementShowBlockedTasks(true);
    seedTasks([makeTask('task-1', 'InProgress', {
      archived_at: condition === 'archived' ? '2026-09-06' : null,
      draft: condition === 'draft', is_blocked: condition === 'blocked',
    })]);
    if (condition === 'archived') useViewFilterStore.setState({ implement: { ...DEFAULT_IMPLEMENT_VIEW_FILTERS, showArchived: true } });
    if (condition === 'no-capability') removeTauriRuntimeMock();
    const action = await openReviewAction();
    if (condition === 'archived' || condition === 'draft') expect(action).toBeUndefined();
    else expect(action?.disabled).toBe(true);
  });

  it('renders a fixed dot for pending tasks without streaming', async () => {
    seedStores('Pending');

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="idle_prompt"]')
    ).not.toBeNull();
    expect(document.body.querySelector('aside[data-tour-id="operate-executions"]')).not.toBeNull();
    expect(document.body.querySelector('h2')).toBeNull();
  });

  const openTaskFilters = async () => {
    const trigger = document.querySelector<HTMLButtonElement>('[data-tour-id="implement-task-filters"]')!;
    await act(async () => { trigger.click(); await flushRender(); });
    return trigger;
  };

  it('shows actionable tasks by default and lets users toggle the three status filters', async () => {
    useViewFilterStore.setState({ implement: { ...DEFAULT_IMPLEMENT_VIEW_FILTERS }, isHydrated: true });
    seedTasks([
      makeTask('ready', 'Pending'),
      makeTask('working', 'InProgress'),
      makeTask('waiting', 'AwaitingResponse'),
      makeTask('done', 'Completed'),
    ]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    expect(document.querySelector('[aria-label="Task status summary"]')).toBeNull();
    expect(document.querySelector('[data-tour-id="implement-project-filter"]')).toBeNull();
    const trigger = await openTaskFilters();
    const panel = document.getElementById(trigger.getAttribute('aria-controls')!);
    expect(panel?.querySelector('[data-tour-id="implement-project-filter"]')).toBeTruthy();
    expect(panel?.querySelectorAll('[role="checkbox"]')).toHaveLength(2);
    const filters = [...panel!.querySelectorAll<HTMLButtonElement>('[aria-label="Task status summary"] button')];
    expect(filters.map(button => button.textContent)).toEqual(['In progress1', 'Completed1', 'Snoozed0', 'Archives0']);
    expect(getLastVirtualListKeys()).toEqual(['task:ready', 'task:waiting']);
    for (const [index, visible] of ['task:working', 'task:done'].entries()) {
      await act(async () => { filters[index].click(); await flushRender(); });
      expect(getLastVirtualListKeys()).toEqual([visible]);
      expect(filters[index].getAttribute('aria-pressed')).toBe('true');
      await act(async () => { filters[index].click(); await flushRender(); });
      expect(getLastVirtualListKeys()).toEqual(['task:ready', 'task:waiting']);
    }
    await act(async () => { filters[0].click(); trigger.click(); await flushRender(); });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[aria-label="Task status summary"]')).toBeNull();
    expect(getLastVirtualListKeys()).toEqual(['task:working']);
  });

  const clickSnoozeMenuItem = async (label: string) => {
    const action = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent?.trim() === label)!;
    await act(async () => { action.click(); await flushRender(); });
  };

  const openSnoozeMenu = async (label = 'Snooze…') => {
    await act(async () => { document.querySelector<HTMLButtonElement>('button[title="Task actions"]')!.click(); await flushRender(); });
    await clickSnoozeMenuItem(label);
  };

  it('reports a task with a preset, changes the report, and wakes it manually', async () => {
    seedTasks([makeTask('ready', 'Pending')]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    await openTaskFilters();
    const snoozed = document.querySelector<HTMLButtonElement>('button[title="Snoozed"]')!;
    await openSnoozeMenu();
    await clickSnoozeMenuItem('Dans 1 heure');
    expect(getLastVirtualListKeys()).toEqual([]);
    expect(snoozed.textContent).toBe('Snoozed1');
    await act(async () => { snoozed.click(); await flushRender(); });
    expect(getLastVirtualListKeys()).toEqual(['task:ready']);
    expect(getTaskCard()?.textContent).toContain('Revient');

    await openSnoozeMenu('Change snooze…');
    await clickSnoozeMenuItem('Sans échéance');
    expect(getTaskCard()?.textContent).toContain('Sans échéance');
    await act(async () => { document.querySelector<HTMLButtonElement>('button[title="Task actions"]')!.click(); await flushRender(); });
    await clickSnoozeMenuItem('Cancel snooze');
    expect(snoozed.textContent).toBe('Snoozed0');
    await act(async () => { snoozed.click(); await flushRender(); });
    expect(getLastVirtualListKeys()).toEqual(['task:ready']);
  });

  it('reports a task for a custom duration starting at confirmation', async () => {
    seedTasks([makeTask('ready', 'Pending')]);
    const activateTask = mock(async () => undefined);
    useTaskStore.setState({ activateTask });
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    await openSnoozeMenu();
    await clickSnoozeMenuItem('Personnaliser…');
    const dialog = document.querySelector('[role="dialog"]')!;
    const mode = dialog.querySelector<HTMLSelectElement>('select')!;
    await act(async () => {
      mode.click();
      mode.value = 'duration';
      mode.dispatchEvent(new window.Event('change', { bubbles: true }));
      await flushRender();
    });
    const unit = dialog.querySelectorAll<HTMLSelectElement>('select')[1]!;
    await act(async () => {
      unit.value = 'days';
      unit.dispatchEvent(new window.Event('change', { bubbles: true }));
      dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
      await flushRender();
    });

    const now = Date.now();
    const confirm = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Reporter')!;
    await act(async () => { confirm.click(); await flushRender(); });
    const until = useViewFilterStore.getState().implement.snoozedUntilByTaskId?.ready ?? 0;
    expect(until).toBeGreaterThanOrEqual(now + 86_400_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 86_400_000);
    expect(useViewFilterStore.getState().implement.snoozeShortcutMinutes).toBe(1440);
    expect(activateTask).not.toHaveBeenCalled();
    expect(getLastVirtualListKeys()).toEqual([]);
  });

  it('wakes snoozed tasks when a request arrives, the user sends a message, or the task fails', async () => {
    const { subscribeToTaskSnoozeWake } = await import('../../composition/taskSnoozeWake');
    seedStores('Pending');
    useChatStore.setState(state => ({
      hydrationStatus: 'ready',
      conversations: state.conversations.map(conversation => ({ ...conversation, scope_mode: 'Implement' })),
      messageLoadStatusByConversationId: { 'conversation-1': 'ready' },
    }));
    const unsubscribe = subscribeToTaskSnoozeWake();
    try {
      const snooze = () => useViewFilterStore.getState().setImplementTaskSnooze('task-1', Date.now() + 60_000);
      snooze();
      useChatStore.setState({ pendingToolApprovalByConversationId: {
        'conversation-1': { toolCallId: 'confirmation', summary: 'Confirm' },
      } as never });
      expect(useViewFilterStore.getState().implement.snoozedUntilByTaskId).toBeUndefined();
      snooze();
      expect(useViewFilterStore.getState().implement.snoozedUntilByTaskId?.['task-1']).toBeDefined();
      const message = { id: 'user-reply', task_id: 'task-1', conversation_id: 'conversation-1', role: 'user' as const, content: 'Continue', timestamp: new Date().toISOString() };
      useChatStore.setState({ messagesByConversationId: { 'conversation-1': [message] } });
      expect(useViewFilterStore.getState().implement.snoozedUntilByTaskId).toBeUndefined();
      snooze();
      useTaskStore.setState({ tasks: useTaskStore.getState().tasks.map(task => ({ ...task, status: 'Failed' })) });
      expect(useViewFilterStore.getState().implement.snoozedUntilByTaskId).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it('returns a snoozed task to the default list when its deadline passes', async () => {
    seedTasks([makeTask('ready', 'Pending')]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    await act(async () => {
      useViewFilterStore.getState().setImplementTaskSnooze('ready', Date.now() + 200);
      await flushRender();
    });
    expect(getLastVirtualListKeys()).toEqual([]);
    await act(async () => { await Bun.sleep(250); });
    expect(getLastVirtualListKeys()).toEqual(['task:ready']);
  });

  it('filters blocked tasks and preserves requests and failures without duplicates', async () => {
    const dependent = makeTask('later', 'Blocked', { title: 'Later task', is_blocked: true, blocked_by_task_ids: ['task-1'], dependencies: ['task-1'] });
    seedTasks([
      makeTask('task-1', 'InProgress', { title: 'Active task' }), dependent, dependent,
      makeTask('question', 'AwaitingResponse', { title: 'Needs answer' }),
      makeTask('config', 'Blocked', { title: 'Needs setup', blocked_by_task_ids: [] }),
      makeTask('failed', 'Failed', { title: 'Failed task' }),
      makeTask('done', 'Completed', { title: 'Done task' }),
    ]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    expect(getLastVirtualListKeys()).not.toContain('task:later');
    expect(getLastVirtualListKeys()).toContain('task:question');
    expect(getLastVirtualListKeys()).toContain('task:failed');
    expect(getLastVirtualListKeys()).not.toContain('task:config');
    const toggleAll = async () => {
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-tour-id="implement-task-filters"]')!.click(); await flushRender(); });
      const toggle = [...document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find(button => button.textContent === 'Blocked tasks')!;
      await act(async () => { toggle.click(); await flushRender(); document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await flushRender(); });
    };
    await toggleAll();
    expect(getLastVirtualListKeys().filter(key => key === 'task:later')).toHaveLength(1);
    expect(useTaskStore.getState().tasks.find(task => task.id === 'later')?.status).toBe('Blocked');
    await toggleAll();
    expect(getLastVirtualListKeys()).not.toContain('task:later');
    expect(getLastVirtualListKeys()).toContain('task:question');
    await act(async () => {
      useTaskStore.setState({ tasks: useTaskStore.getState().tasks.map(task => task.id === 'later' ? { ...task, status: 'Pending', is_blocked: false, blocked_by_task_ids: [] } : task) });
      await flushRender();
    });
    expect(getLastVirtualListKeys()).toContain('task:later');
  });

  it('defaults to actionable tasks while leaving background activity available in the filter', async () => {
    useViewFilterStore.setState({ implement: { ...DEFAULT_IMPLEMENT_VIEW_FILTERS } });
    seedTasks([
      makeTask('ready', 'Pending', { title: 'Ready action' }),
      makeTask('working', 'InProgress', { title: 'Background task' }),
      makeTask('question', 'AwaitingResponse', { title: 'Needs reply' }),
      makeTask('failed', 'Failed', { title: 'Needs repair' }),
      makeTask('done', 'Completed', { title: 'Done task' }),
    ]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    expect(getLastVirtualListKeys()).toEqual(['task:ready', 'task:question', 'task:failed']);
    await openTaskFilters();
    expect(document.querySelector('button[title="In progress"]')!.textContent).toBe('In progress1');
    const background = [...document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find(button => button.textContent === 'Without interaction')!;
    expect(background.getAttribute('aria-checked')).toBe('false');
    await act(async () => { background.click(); await flushRender(); });
    expect(getLastVirtualListKeys()).toContain('task:working');
    expect(getLastVirtualListKeys()).toContain('task:done');
  });

  it('combines display filters with the Archives button without double-counting tasks', async () => {
    seedTasks([
      makeTask('ready', 'Pending', { title: 'Ready action' }),
      makeTask('working', 'InProgress', { title: 'Automatic task' }),
      makeTask('question', 'AwaitingResponse', { title: 'Needs reply' }),
      makeTask('blocked', 'Blocked', { title: 'Blocked task', is_blocked: true }),
      makeTask('archive', 'Completed', { title: 'Old task', archived_at: '2026-01-01' }),
    ]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    const trigger = document.querySelector<HTMLButtonElement>('[data-tour-id="implement-task-filters"]')!;
    await act(async () => { trigger.click(); await flushRender(); });
    const option = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find(button => button.textContent === label)!;
    await act(async () => { option('Without interaction').click(); await flushRender(); });
    expect(getLastVirtualListKeys()).toEqual(['task:ready', 'task:question']);
    expect(document.activeElement).toBe(option('Without interaction'));
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const archives = () => document.querySelector<HTMLButtonElement>('button[title="Archives"]')!;
    expect(archives().textContent).toBe('Archives1');
    await act(async () => { option('Blocked tasks').click(); archives().click(); await flushRender(); });
    expect(getLastVirtualListKeys()).toEqual(['task:ready', 'task:question', 'task:blocked', 'task:archive']);
    expect(document.querySelector('button[title="Completed"]')!.textContent).toBe('Completed1');
    expect([...document.querySelectorAll('[data-tour-id="implement-task-card"]')].find(card => card.getAttribute('aria-label') === 'Old task')?.getAttribute('title')).toContain('Archives');
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await flushRender(); });
    expect(document.activeElement).toBe(trigger);
    await act(async () => { trigger.click(); await flushRender(); });
    expect(option('Without interaction').getAttribute('aria-checked')).toBe('false');
    expect(option('Blocked tasks').getAttribute('aria-checked')).toBe('true');
    expect(archives().getAttribute('aria-pressed')).toBe('true');
  });

  it.each(['fr', 'en'])('%s shows a rejected Direct restore and keeps the archived task visible', async (language) => {
    frenchTaskErrors = language === 'fr';
    seedTasks([makeTask('archived-direct', 'Completed', {
      title: 'Archived Direct', standalone_kind: 'manual_feature', task_kind: 'direct',
      archived_at: '2026-01-01', archive_reason: 'merged',
    })]);
    const restoreTask = mock(async () => { throw new Error('Direct-edit project already has an active task: Other Direct'); });
    useTaskStore.setState({ restoreTask: restoreTask as never });
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    await act(async () => {
      useViewFilterStore.getState().setImplementShowArchived(true);
      await flushRender();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[title="Task actions"]')?.click();
      await flushRender();
    });
    const restore = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((button) => button.textContent?.trim() === 'Restore');
    expect(restore).toBeDefined();
    await act(async () => { restore?.click(); await flushRender(); });
    expect(restoreTask).toHaveBeenCalledWith('archived-direct');
    expect(notifyMock.error).toHaveBeenCalledWith(language === 'fr'
      ? 'Ce projet en édition directe possède déjà une tâche active : Other Direct'
      : 'This direct-edit project already has an active task: Other Direct');
    expect(document.body.textContent).toContain('Archived Direct');
    expect(useTaskStore.getState().tasks[0].archived_at).toBe('2026-01-01');
  });

  it('shows reply-required, blocked and failed tasks by default with their reasons', async () => {
    useViewFilterStore.getState().setImplementShowBlockedTasks(true);
    seedTasks([
      makeTask('waiting-task', 'AwaitingResponse', { title: 'Reply required task' }),
      makeTask('blocked-task', 'Blocked', { title: 'Actually blocked task', is_ready: false }),
      makeTask('blocked-in-progress', 'InProgress', {
        title: 'Dependency blocked task',
        is_blocked: true,
        is_ready: false,
      }),
      makeTask('active-task', 'InProgress', { title: 'Active task' }),
      makeTask('failed-task', 'Failed', { title: 'Failed task', is_ready: false }),
      makeTask('merge-blocked-task', 'AwaitingResponse', {
        title: 'Merge blocked task',
        is_ready: false,
      }),
      makeTask('merge-failed-task', 'AwaitingResponse', {
        title: 'Merge failed task',
        is_ready: false,
      }),
      makeTask('legacy-task', 'Paused' as TaskStatus, {
        title: 'Legacy status task',
      }),
      makeTask('completed-blocked-task', 'Completed', {
        title: 'Reblocked completed task',
        is_blocked: true,
        is_ready: false,
      }),
    ]);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      mergeWorkflowRuntimeByTaskId: {
        'merge-blocked-task': {
          taskId: 'merge-blocked-task',
          kind: 'task_completion',
          phase: 'blocked',
          taskStatus: 'AwaitingResponse',
          review: {
            taskId: 'merge-blocked-task',
            title: 'Merge blocked task',
            taskSource: 'standalone',
            planId: null,
            planTitle: null,
            targetBranch: 'develop',
          },
          repositories: [],
          blockedRepositories: [],
          message: 'Resolve merge blockers.',
          lastLoadedAt: '2026-09-04T10:00:00.000Z',
        },
        'merge-failed-task': {
          taskId: 'merge-failed-task',
          kind: 'task_completion',
          phase: 'failed',
          taskStatus: 'AwaitingResponse',
          review: {
            taskId: 'merge-failed-task',
            title: 'Merge failed task',
            taskSource: 'standalone',
            planId: null,
            planTitle: null,
            targetBranch: 'develop',
          },
          repositories: [],
          blockedRepositories: [],
          message: 'Retry merge.',
          lastLoadedAt: '2026-09-04T10:00:00.000Z',
        },
      },
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    await openTaskFilters();
    const summary = document.body.querySelector('[aria-label="Task status summary"]')!;
    const filters = [...summary.querySelectorAll<HTMLButtonElement>('button')];
    expect(filters.map(button => button.textContent)).toEqual(['In progress1', 'Completed0', 'Snoozed0', 'Archives0']);
    expect(getSectionSummaries()).toEqual([]);
    for (const title of ['Reply required task', 'Actually blocked task', 'Dependency blocked task', 'Failed task', 'Merge blocked task', 'Merge failed task', 'Legacy status task', 'Reblocked completed task']) {
      expect(document.body.textContent).toContain(title);
    }
    expect(document.body.textContent).toContain('Active task');
    const cards = [...document.body.querySelectorAll('[data-tour-id="implement-task-card"]')];
    expect(cards.find(card => card.getAttribute('aria-label') === 'Failed task')?.getAttribute('title')).toContain('Failed');
    expect(cards.find(card => card.getAttribute('aria-label') === 'Actually blocked task')?.getAttribute('title')).toContain('Blocked');
    expect(cards.every(card => card.querySelectorAll('p').length === 0)).toBe(true);
    await act(async () => { summary.querySelector<HTMLButtonElement>('[title="In progress"]')!.click(); await flushRender(); });
    expect(document.body.textContent).toContain('Active task');
    expect(document.body.textContent).not.toContain('Failed task');
  });

  it('tracks mixed attention, pending approvals during streaming, resolution and navigation', async () => {
    useViewFilterStore.getState().setImplementShowBlockedTasks(true);
    seedTasks([
      makeTask('task-1', 'InProgress', { conversation_id: 'conversation-1', title: 'Approval task' }),
      makeTask('review', 'InReview', { title: 'Review task' }),
      makeTask('waiting', 'AwaitingResponse', { title: 'Unloaded waiting task' }),
      makeTask('blocked', 'InReview', { is_blocked: true, title: 'Blocked review' }),
      makeTask('completed', 'Completed', { title: 'Completed task' }),
      makeTask('archived', 'InReview', { archived_at: 'today', title: 'Archived task' }),
    ], { isStreaming: true });
    const activateTask = mock(async (id: string) => { useAppStore.setState({ selectedTaskId: id }); });
    const selectConversation = mock(async () => true);
    useTaskStore.setState({ activateTask });
    useChatStore.setState({
      selectConversation,
      pendingToolApprovalByConversationId: { 'conversation-1': { toolCallId: 'call', summary: 'Approval' } } as never,
    });
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    await openTaskFilters();
    expect(document.body.querySelector('button[title="In progress"]')?.textContent).toBe('In progress1');
    expect(document.body.querySelector('[data-task-status-indicator-state="running"]')).toBeNull();
    expect(getLastVirtualListKeys().slice(0, 3)).toEqual(['task:task-1', 'task:waiting', 'task:blocked']);
    expect(document.body.textContent).toContain('Next: open the approval request');
    await act(async () => { (getTaskCard() as HTMLElement)?.click(); await flushRender(); });
    expect(activateTask).toHaveBeenCalledWith('task-1');
    expect(selectConversation).toHaveBeenCalledWith('conversation-1');
    await act(async () => {
      useChatStore.setState({ pendingToolApprovalByConversationId: {} });
      useTaskStore.setState({ tasks: useTaskStore.getState().tasks.map((task) =>
        task.id === 'review' ? { ...task, status: 'Completed' } : task) });
      await flushRender();
    });
    expect(getLastVirtualListKeys()).toContain('task:waiting');
    expect(getLastVirtualListKeys()).toContain('task:blocked');
    expect(document.body.querySelector('[data-task-status-indicator-state="running"]')).not.toBeNull();
  });

  it('updates waits on questionnaire replies without rendering each text fragment', async () => {
    seedTasks([makeTask('task-1', 'AwaitingResponse', { conversation_id: 'conversation-1' })]);
    const message = { id: 'question', task_id: 'task-1', conversation_id: 'conversation-1', role: 'assistant' as const,
      content: 'Text', timestamp: '2026-09-04T10:00:00Z' };
    useChatStore.setState({ messagesByConversationId: { 'conversation-1': [message] } });
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    expect(document.body.querySelector('[data-task-status-indicator-state="awaiting_response"]')).not.toBeNull();
    const renders = virtualListRowKeys.length;
    await act(async () => {
      useChatStore.setState({ messagesByConversationId: { 'conversation-1': [{ ...message, content: 'Text fragment' }] } });
      await flushRender();
    });
    expect(virtualListRowKeys.length).toBe(renders);
    const question = { ...message, questionnaire: { source: 'tool' as const,
      questions: [{ id: 'target', prompt: 'Which?', choices: ['A', 'B', 'C'] as [string, string, string] }] } };
    await act(async () => {
      useChatStore.setState({ messagesByConversationId: { 'conversation-1': [question] } });
      await flushRender();
    });
    await act(async () => {
      useChatStore.setState({ messagesByConversationId: { 'conversation-1': [question, { ...message, id: 'reply', role: 'user' }] } });
      await flushRender();
    });
    expect(document.body.querySelector('[data-task-status-indicator-state="awaiting_response"]')).toBeNull();
    expect(document.body.querySelector('[data-task-status-indicator-state="idle_prompt"]')).not.toBeNull();
  });

  it('combines project, search and archive filters for tasks awaiting a reply', async () => {
    seedTasks([
      makeTask('first', 'AwaitingResponse', { title: 'Alpha review' }),
      makeTask('second', 'AwaitingResponse', { title: 'Beta review', project_id: 'project-2', project_ids: ['project-2'] }),
      makeTask('archived', 'AwaitingResponse', { title: 'Archived review', archived_at: 'today' }),
    ]);
    useAppStore.setState({ standaloneProjects: [makeProject('project-2', '/tmp/project-2', 'Project Two')] });
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    await act(async () => {
      useViewFilterStore.getState().setImplementProjectFilter('project-2');
      await flushRender();
    });
    expect(getLastVirtualListKeys()).toEqual(['task:second']);
    await act(async () => {
      useViewFilterStore.getState().setImplementProjectFilter('__all_projects__');
      useViewFilterStore.getState().setImplementShowArchived(true);
      await flushRender();
    });
    expect(getLastVirtualListKeys()).toEqual(['task:first', 'task:second', 'task:archived']);
    await act(async () => { useViewFilterStore.getState().setImplementShowArchived(false); await flushRender(); });
    expect(getLastVirtualListKeys()).toEqual(['task:first', 'task:second']);
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-tour-id="implement-search-toggle"]')?.click();
      await flushRender();
    });
    const input = document.body.querySelector<HTMLInputElement>('[data-tour-id="implement-task-search"] input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(input, 'Beta');
      input?.dispatchEvent(new window.Event('input', { bubbles: true }));
      await flushRender();
    });
    expect(getLastVirtualListKeys()).toEqual(['task:second']);
  });

  it('shows the review action for one and multiple repositories', async () => {
    for (const projectIds of [['project-1'], ['project-1', 'project-2']]) {
      await act(async () => {
        seedTasks([makeTask('review', 'InReview', {
          project_ids: projectIds,
          execution_targets: projectIds.map((projectId) => ({ projectId, branchName: 'feature/review', worktreeKey: projectId })),
        })]);
        useAppStore.setState({ standaloneProjects: [makeProject('project-2', '/tmp/project-2', 'Project Two')] });
        root?.render(<TaskQueueComponent />);
        await flushRender();
      });
      expect(getTaskCardDetails()).toContain('Next: open the review');
    }
  });

  it('describes finalization for plans', async () => {
    seedTasks([makeTask('finalize', 'InReview', { task_source: 'plan_finalization' })]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    expect(getTaskCardDetails()).toContain('Next: finalize the plan');
  });

  it('searches within the active task filters and activates the selected result', async () => {
    const activateTask = mock(async () => undefined);
    seedTasks([
      makeTask('ready-task', 'Pending', { title: 'Préparer le déploiement' }),
      makeTask('blocked-task', 'Blocked', {
        title: 'Déploiement bloqué',
        is_blocked: true,
        is_ready: false,
      }),
    ]);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      activateTask: activateTask as never,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(document.body.querySelector('[data-tour-id="implement-task-search"]')).toBeNull();
    const searchToggle = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="implement-search-toggle"]'
    );
    expect(searchToggle?.className).toContain('h-7 w-7');
    await act(async () => {
      searchToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushRender();
    });

    const searchInput = document.body.querySelector<HTMLInputElement>(
      '[data-tour-id="implement-task-search"] input'
    );
    const header = searchInput?.closest('.h-12');
    const openSearchToggle = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="implement-search-toggle"]'
    );
    const searchBar = document.body.querySelector<HTMLElement>(
      '[data-tour-id="implement-task-search"]'
    );
    expect(header).not.toBeNull();
    expect(header?.className).toContain('gap-2');
    expect(openSearchToggle?.className).toContain('h-8 w-8');
    expect(searchBar?.className).toContain('focus-within:border-border');
    expect(searchBar?.className).toContain('focus-within:ring-0');
    const valueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set;
    await act(async () => {
      valueSetter?.call(searchInput, 'DEPLOIEMENT');
      searchInput?.dispatchEvent(new window.Event('input', { bubbles: true }));
      await flushRender();
    });

    expect(document.body.textContent).toContain('Préparer le déploiement');
    expect(document.body.textContent).not.toContain('Déploiement bloqué');

    const resultCard = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="button"][tabindex="0"]')
    ).find((element) => element.textContent?.includes('Préparer le déploiement'));
    await act(async () => {
      resultCard?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushRender();
    });
    expect(activateTask).toHaveBeenCalledWith('ready-task');

    await act(async () => {
      valueSetter?.call(searchInput, 'conversation');
      searchInput?.dispatchEvent(new window.Event('input', { bubbles: true }));
      await flushRender();
    });
    expect(document.body.textContent).toContain('No task matches this search.');
  });

  it('sends task workspace errors to an actionable retry notification', async () => {
    seedStores('Pending');
    const activateTask = mock(() => undefined);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      activateTask: activateTask as never,
      lastError:
        'Cannot create a task worktree for feature/demo because that branch is still checked out in the primary repository and has uncommitted changes',
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(document.body.textContent).not.toContain('Macro could not prepare the task workspace');
    expect(document.body.textContent).not.toContain('Commit, stash, or discard');
    expect(notifyMock.actionRequired).toHaveBeenCalledTimes(1);
    const [title, options] = notifyMock.actionRequired.mock.calls[0] as [
      string,
      {
        tone: string;
        notificationKey: string;
        description: string;
        actions: Array<{ label: string; onClick: () => void }>;
      },
    ];
    expect(title).toBe('Macro could not prepare the task workspace');
    expect(options.tone).toBe('error');
    expect(options.notificationKey).toContain('implement-task-error:');
    expect(options.description).toContain('Commit, stash, or discard');
    expect(options.actions[0]?.label).toBe('Retry');

    await act(async () => {
      options.actions[0]?.onClick();
      await flushRender();
    });
    expect(activateTask).toHaveBeenCalledWith('task-1');
  });

  it('suppresses a stale merge-runtime error on a Pending task without an active merge runtime', async () => {
    seedStores('Pending');
    useTaskStore.setState({
      ...useTaskStore.getState(),
      lastError: 'Cannot complete task while repository has uncommitted changes.',
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(notifyMock.actionRequired).not.toHaveBeenCalled();
    expect(notifyMock.error).not.toHaveBeenCalled();
    expect(notifyMock.warning).not.toHaveBeenCalled();
  });

  it('ignores stale failed merge summaries after a task is reopened', async () => {
    seedTasks([
      makeTask('task-1', 'InProgress', {
        title: 'Reopened task',
        merge_workflow_summary: {
          kind: 'task_completion',
          phase: 'failed',
          taskStatus: 'Failed',
          repositoryCount: 2,
          mergedRepositoryCount: 0,
          blockedRepositoryCount: 0,
          unresolvedRepositoryCount: 2,
          updatedAt: '2026-04-23T09:00:00.000Z',
          message: 'Automatic merge failed',
        },
      }),
    ]);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      lastError: 'Cannot complete task while repository has uncommitted changes.',
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="merge_failed"]')
    ).toBeNull();
    expect(
      document.body.querySelector('[data-task-status-indicator-state="idle_prompt"]')
    ).not.toBeNull();
    expect(notifyMock.actionRequired).not.toHaveBeenCalled();
    expect(notifyMock.error).not.toHaveBeenCalled();
    expect(notifyMock.warning).not.toHaveBeenCalled();
  });

  it('suppresses a worktree-style error on a dependency-blocked task', async () => {
    seedTasks([makeTask('task-1', 'Pending', {
      is_blocked: true,
      blocked_by: ['task-0'],
      blocked_by_task_ids: ['task-0'],
    })]);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      lastError: 'Cannot complete task while repository has uncommitted changes.',
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(notifyMock.actionRequired).not.toHaveBeenCalled();
    expect(notifyMock.error).not.toHaveBeenCalled();
    expect(notifyMock.warning).not.toHaveBeenCalled();
  });

  it('surfaces a merge-runtime error when a task has an active failed merge runtime', async () => {
    seedTasks([makeTask('task-1', 'Failed', {
      is_blocked: false,
    })]);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      lastError: 'Cannot complete task while repository has uncommitted changes.',
      mergeWorkflowRuntimeByTaskId: {
        'task-1': {
          taskId: 'task-1',
          kind: 'task_completion',
          phase: 'failed',
          taskStatus: 'Failed',
          review: {
            taskId: 'task-1',
            title: 'Task 1',
            taskSource: 'standalone',
            planId: null,
            planTitle: null,
            targetBranch: 'develop',
          },
          repositories: [],
          blockedRepositories: [],
          message: 'Resolve the repository blockers before retrying the merge.',
          lastLoadedAt: '2026-04-22T10:00:00.000Z',
        },
      },
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(notifyMock.actionRequired).toHaveBeenCalledTimes(1);
  });

  it('offers no branch remediation actions in the demo queue', async () => {
    seedStores('Pending');
    const message = 'Base branch develop is missing';
    useTaskStore.setState({
      lastError: message,
      missingBaseBranchIssue: {
        kind: 'missing_base_branch', taskId: 'task-1', projectId: 'project-1',
        repoPath: '/tmp/project-1', targetBranchName: 'develop', missingRef: 'develop', message,
      },
    });
    const { default: DemoTaskQueue } = await import('../../demo/DemoTaskQueue');
    await act(async () => {
      root?.render(<DemoTaskQueue />);
      await flushRender();
    });
    expect(notifyMock.actionRequired).not.toHaveBeenCalled();
  });

  it('scopes the toast notification key to the selected task id', async () => {
    seedStores('Pending');
    useTaskStore.setState({
      ...useTaskStore.getState(),
      lastError: 'Cannot create a task worktree for feature/demo because that branch is still checked out in the primary repository and has uncommitted changes',
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(notifyMock.actionRequired).toHaveBeenCalledTimes(1);
    const options = notifyMock.actionRequired.mock.calls[0]?.[1] as { notificationKey?: string };
    expect(options?.notificationKey).toContain('implement-task-error:task-1:');
  });

  it('sends read-only scope warnings to an actionable notification instead of rendering inline', async () => {
    seedStores('Pending');
    const setSelectedProject = mock(() => undefined);
    const openProjectGitFlowModal = mock(() => undefined);
    useAppStore.setState({
      ...useAppStore.getState(),
      setSelectedProject: setSelectedProject as never,
      openProjectGitFlowModal: openProjectGitFlowModal as never,
      projectGroups: [
        {
          id: 'group-1',
          name: 'Project Group',
          isOpen: true,
          projects: [
            {
              ...makeProject('project-1', '/tmp/project-1', 'Project One'),
              isReadOnly: true,
              readOnlyReason: 'missing_git',
            },
          ],
        },
      ] as never,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(document.body.textContent).not.toContain('This scope is currently read-only.');
    expect(document.body.textContent).not.toContain('Implementation needs at least one editable project.');
    expect(notifyMock.actionRequired).toHaveBeenCalledTimes(1);
    const [title, options] = notifyMock.actionRequired.mock.calls[0] as [
      string,
      {
        tone: string;
        notificationKey: string;
        description: string;
        actions: Array<{ label: string; onClick: () => void }>;
      },
    ];
    expect(title).toBe('This scope is currently read-only.');
    expect(options.tone).toBe('warning');
    expect(options.notificationKey).toBe('implement-read-only-scope:group-1');
    expect(options.description).toContain('Implementation needs at least one editable project.');
    expect(options.actions[0]?.label).toBe('Initialize Git');

    await act(async () => {
      options.actions[0]?.onClick();
      await flushRender();
    });
    expect(setSelectedProject).toHaveBeenCalledWith('project-1');
    expect(openProjectGitFlowModal).toHaveBeenCalledWith('project-1');
  });

  it('keeps task Git setup errors actionable through project settings notifications', async () => {
    seedStores('Pending');
    const setSelectedProject = mock(() => undefined);
    const openProjectGitFlowModal = mock(() => undefined);
    useAppStore.setState({
      ...useAppStore.getState(),
      setSelectedProject: setSelectedProject as never,
      openProjectGitFlowModal: openProjectGitFlowModal as never,
    });
    useTaskStore.setState({
      ...useTaskStore.getState(),
      lastError: 'Base branch develop does not exist in this repository.',
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(document.body.textContent).not.toContain('Macro could not find the base branch');
    expect(notifyMock.actionRequired).toHaveBeenCalledTimes(1);
    const [title, options] = notifyMock.actionRequired.mock.calls[0] as [
      string,
      {
        tone: string;
        notificationKey: string;
        actions: Array<{ label: string; onClick: () => void }>;
      },
    ];
    expect(title).toBe('Macro could not find the base branch');
    expect(options.tone).toBe('warning');
    expect(options.notificationKey).toContain('implement-task-error:');
    expect(options.actions[0]?.label).toBe('Project settings');

    await act(async () => {
      options.actions[0]?.onClick();
      await flushRender();
    });
    expect(setSelectedProject).toHaveBeenCalledWith('project-1');
    expect(openProjectGitFlowModal).toHaveBeenCalledWith('project-1');
  });

  it('adds archives to the active list and retains their cleanup actions', async () => {
    seedTasks([
      makeTask('task-1', 'Pending', {
        title: 'Active task',
        sequence_index: 0,
      }),
      makeTask('archived-task', 'Completed', {
        title: 'Archived task',
        archived_at: '2026-04-30T10:00:00.000Z',
        archive_reason: 'Done',
        sequence_index: 1,
      }),
    ]);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      archivedTaskCleanupByTaskId: {
        'archived-task': {
          operationId: 'cleanup-archived-task',
          taskId: 'archived-task',
          archiveToken: '2026-04-30T10:00:00.000Z',
          targets: [{
            worktreeKey: 'project-1::feature/archived-task',
            repoPath: '/tmp/project-1',
            branchName: 'feature/archived-task',
            worktreePath: '/tmp/project-1/.macro/worktrees/archived-task',
            worktreeRemoved: false,
            branchRemoved: false,
            state: 'dirty',
          }],
          createdAt: '2026-04-30T10:00:00.000Z',
          updatedAt: '2026-04-30T10:00:00.000Z',
        },
      },
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(getLastVirtualListKeys()).toEqual(['task:task-1']);
    expect(getSectionSummaries()).toEqual([]);
    expect(document.body.textContent).toContain('Active task');
    expect(document.body.textContent).not.toContain('Archived task');

    const filterToggle = document.body.querySelector<HTMLButtonElement>('[data-tour-id="implement-task-filters"]')!;
    expect(document.querySelector('[data-tour-id="implement-archive-toggle"]')).toBeNull();
    await act(async () => { filterToggle.click(); await flushRender(); });
    const archives = document.querySelector<HTMLButtonElement>('button[title="Archives"]')!;
    expect(archives.getAttribute('aria-pressed')).toBe('false');
    await act(async () => { archives.click(); await flushRender(); });
    expect(archives.getAttribute('aria-pressed')).toBe('true');
    expect(getLastVirtualListKeys()).toEqual(['task:task-1', 'task:archived-task']);
    expect(getSectionSummaries()).toEqual([]);
    expect(document.body.textContent).toContain('Active task');
    expect(document.body.textContent).toContain('Archived task');
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await flushRender(); });

    const archivedCard = [...document.querySelectorAll<HTMLElement>('[data-tour-id="implement-task-card"]')].find(card => card.textContent?.includes('Archived task'))!;
    const taskActions = archivedCard.querySelector<HTMLButtonElement>('button[title="Task actions"]');
    await act(async () => {
      taskActions?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushRender();
    });
    expect(document.body.querySelector('[role="menu"]')?.textContent)
      .toContain('Clean up worktree');
  });

  it.each(['failed', 'uncertain'] as const)('translates workflow %s attention in the AGSDL namespace', async (state) => {
    seedTasks([makeTask('workflow-attention', 'Pending', {
      workflow_execution: {
        state, runAttention: { state, activationIds: [] },
      },
    })]);
    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });
    expect(document.body.textContent).toContain(`${frenchTranslator.t(`agsdl.execution.state.${state}`, { ns: 'agsdl' })} · View workflow`);
  });

  it('warns after archiving succeeds with a pending dirty-worktree cleanup', async () => {
    const task = makeTask('archive-with-dirty-worktree', 'Completed', {
      title: 'Archive with local edits',
      standalone_kind: 'manual_feature',
    });
    seedTasks([task]);
    const archiveTask = mock(async (taskId: string) => {
      useTaskStore.setState((state) => ({
        archivedTaskCleanupByTaskId: {
          ...state.archivedTaskCleanupByTaskId,
          [taskId]: {
            operationId: 'cleanup-dirty-worktree',
            taskId,
            archiveToken: '2026-04-30T10:00:00.000Z',
            targets: [{
              worktreeKey: 'project-1::feature/archive-with-dirty-worktree',
              repoPath: '/tmp/project-1',
              branchName: 'feature/archive-with-dirty-worktree',
              worktreePath: '/tmp/project-1/.macro/worktrees/archive-with-dirty-worktree',
              worktreeRemoved: false,
              branchRemoved: false,
              state: 'dirty',
            }],
            createdAt: '2026-04-30T10:00:00.000Z',
            updatedAt: '2026-04-30T10:00:00.000Z',
          },
        },
      }));
    });
    useTaskStore.setState({
      ...useTaskStore.getState(),
      archiveTask: archiveTask as never,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[title="Task actions"]')?.click();
      await flushRender();
    });
    const archiveAction = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((button) => button.textContent?.trim() === 'Archive');
    await act(async () => {
      archiveAction?.click();
      await flushRender();
    });
    const dialog = await waitForCreateDialog();
    const confirmArchive = Array.from(
      dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    ).find((button) => button.textContent?.trim() === 'Archive');
    await act(async () => {
      confirmArchive?.click();
      await flushRender();
    });

    expect(archiveTask).toHaveBeenCalledWith('archive-with-dirty-worktree');
    expect(notifyMock.actionRequired).toHaveBeenCalledTimes(1);
    const [title, options] = notifyMock.actionRequired.mock.calls[0] as [
      string,
      { description: string; actions: Array<{ label: string; onClick: () => void }> },
    ];
    expect(title).toBe('Task archived, cleanup pending');
    expect(options.description).toContain('feature/archive-with-dirty-worktree');
    expect(options.description).toContain('/tmp/project-1/.macro/worktrees/archive-with-dirty-worktree');
    expect(options.actions.map((action) => action.label)).toEqual(['Open worktree', 'Retry']);
    options.actions[0]!.onClick();
    expect(openProjectInExternalApp).toHaveBeenCalledWith({
      targetPath: '/tmp/project-1/.macro/worktrees/archive-with-dirty-worktree', action: 'files', fallbackToSystemFiles: true,
    });
    openProjectInExternalApp.mockRejectedValueOnce(new Error('Could not launch file manager'));
    options.actions[0]!.onClick();
    await Promise.resolve();
    expect(notifyMock.error).toHaveBeenCalledWith('Could not open the worktree', {
      description: 'Could not launch file manager',
    });
  });

  it('opens the repository instead of a removed worktree when branch cleanup remains', async () => {
    const task = makeTask('archive-with-branch-cleanup', 'Completed', {
      title: 'Archive after worktree removal',
      standalone_kind: 'manual_feature',
    });
    seedTasks([task]);
    const archiveTask = mock(async (taskId: string) => {
      useTaskStore.setState((state) => ({
        archivedTaskCleanupByTaskId: {
          ...state.archivedTaskCleanupByTaskId,
          [taskId]: {
            operationId: 'cleanup-branch-only',
            taskId,
            archiveToken: '2026-04-30T10:00:00.000Z',
            targets: [{
              worktreeKey: 'project-1::feature/archive-with-branch-cleanup',
              repoPath: '/tmp/project-1',
              branchName: 'feature/archive-with-branch-cleanup',
              worktreePath: '/tmp/project-1/.macro/worktrees/archive-with-branch-cleanup',
              worktreeRemoved: true,
              branchRemoved: false,
              state: 'failed',
              lastError: 'injected branch deletion failure',
            }],
            createdAt: '2026-04-30T10:00:00.000Z',
            updatedAt: '2026-04-30T10:00:00.000Z',
          },
        },
      }));
    });
    useTaskStore.setState({
      ...useTaskStore.getState(),
      archiveTask: archiveTask as never,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[title="Task actions"]')?.click();
      await flushRender();
    });
    const archiveAction = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((button) => button.textContent?.trim() === 'Archive');
    await act(async () => {
      archiveAction?.click();
      await flushRender();
    });
    const dialog = await waitForCreateDialog();
    const confirmArchive = Array.from(
      dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    ).find((button) => button.textContent?.trim() === 'Archive');
    await act(async () => {
      confirmArchive?.click();
      await flushRender();
    });

    const [, options] = notifyMock.actionRequired.mock.calls[0] as [
      string,
      { description: string; actions: Array<{ label: string; onClick: () => void }> },
    ];
    expect(options.description).toContain('worktree has already been removed');
    expect(options.description).toContain('feature/archive-with-branch-cleanup');
    expect(options.description).toContain('/tmp/project-1');
    expect(options.actions.map((action) => action.label)).toEqual(['Open repository', 'Retry']);
    options.actions[0]!.onClick();
    expect(openProjectInExternalApp).toHaveBeenCalledWith({ targetPath: '/tmp/project-1', action: 'files', fallbackToSystemFiles: true });
  });

  it('provides three display filters and keeps project management in the context menu', async () => {
    seedStores('Pending');

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    const manageProjectsButton = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="implement-task-filters"]'
    );
    expect(manageProjectsButton).not.toBeNull();
    expect(manageProjectsButton?.tagName).toBe('BUTTON');
    expect(manageProjectsButton?.type).toBe('button');
    expect(manageProjectsButton?.tabIndex).toBe(0);
    expect(manageProjectsButton?.getAttribute('aria-label')).toBe('Task filters');
    expect(manageProjectsButton?.getAttribute('title')).toBe('Task filters');

    const searchToggle = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="implement-search-toggle"]'
    );
    await act(async () => {
      searchToggle?.click();
      await flushRender();
    });
    expect(document.body.querySelector('[data-tour-id="implement-task-filters"]')).toBeNull();

    await act(async () => {
      searchToggle?.click();
      await flushRender();
    });

    const restoredManageProjectsButton = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="implement-task-filters"]'
    );
    await act(async () => {
      restoredManageProjectsButton?.click();
      await flushRender();
      expect(document.querySelectorAll('[role="checkbox"]')).toHaveLength(2);
      container!.querySelector('aside')!.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await flushRender();
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent?.trim() === 'Manage projects')!.click();
      await flushRender();
    });

    expect(useAppStore.getState().projectNavigatorOpen).toBe(true);
  });

  it('shows tasks from every project by default and filters them by project', async () => {
    seedTasks([
      makeTask('task-project-1', 'Pending', { title: 'First project task' }),
      makeTask('task-project-2', 'Pending', {
        title: 'Second project task',
        project_id: 'project-2',
        project_ids: ['project-2'],
        execution_targets: [{
          projectId: 'project-2',
          branchName: 'feature/task-project-2',
          worktreeKey: 'project-2::feature/task-project-2',
        }],
      }),
    ]);
    useAppStore.setState({
      ...useAppStore.getState(),
      projectGroups: [
        {
          id: 'group-1',
          name: 'First group',
          isOpen: true,
          projects: [makeProject('project-1', '/tmp/project-1', 'Project One')],
        },
        {
          id: 'group-2',
          name: 'Second group',
          isOpen: true,
          projects: [makeProject('project-2', '/tmp/project-2', 'Project Two')],
        },
      ] as never,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    await openTaskFilters();
    const projectFilter = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="implement-project-filter"]'
    );
    expect(projectFilter?.textContent).toContain('All projects');
    expect(document.body.textContent).toContain('First project task');
    expect(document.body.textContent).toContain('Second project task');

    await act(async () => {
      projectFilter?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushRender();
    });

    const projectTwoOption = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')
    ).find((option) => option.textContent?.includes('Project Two'));
    expect(projectTwoOption).not.toBeUndefined();

    await act(async () => {
      projectTwoOption?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushRender();
    });

    expect(document.body.textContent).not.toContain('First project task');
    expect(document.body.textContent).toContain('Second project task');

    await act(async () => {
      projectFilter?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushRender();
    });

    const allProjectsOption = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')
    ).find((option) => option.textContent?.includes('All projects'));
    expect(allProjectsOption?.querySelector('.tabular-nums')?.textContent).toBe('2');

    const searchInput = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search projects..."]'
    );
    await act(async () => {
      searchInput?.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'ArrowDown',
        bubbles: true,
      }));
      await flushRender();
    });
    expect(document.activeElement).toBe(allProjectsOption ?? null);

    await act(async () => {
      allProjectsOption?.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
      }));
      await flushRender();
    });
    expect(document.activeElement).toBe(projectFilter);
  });

  it('preserves a remembered project filter across a failed bootstrap', async () => {
    useViewFilterStore.getState().setImplementProjectFilter('missing-project');
    useAppStore.setState({
      ...useAppStore.getState(),
      standaloneProjects: [],
      projectGroups: [],
      isLoading: false,
      lastError: 'Workspace bootstrap failed',
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });
    expect(useViewFilterStore.getState().implement.projectId).toBe('missing-project');

    await act(async () => {
      useAppStore.setState({ lastError: null });
      await flushRender();
    });
    expect(useViewFilterStore.getState().implement.projectId)
      .toBe(DEFAULT_IMPLEMENT_VIEW_FILTERS.projectId);
  });

  it.each([true, false])('opens the system launcher from the + button with projects available=%s', async (hasProjects) => {
    seedTasks(hasProjects ? [makeTask('task-1', 'Pending')] : []);
    const setMode = mock(() => undefined);
    useAppStore.setState({ setMode });
    if (!hasProjects) {
      useAppStore.setState({ standaloneProjects: [], projectGroups: [], selectedProjectId: null, selectedGroupId: null });
    }
    const { useArchitectLaunchStore } = await import('../../stores/useArchitectLaunchStore');
    useArchitectLaunchStore.getState().close();
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });

    try {
      const button = document.querySelector<HTMLButtonElement>('[data-tour-id="implement-launch-system"]')!;
      expect(button.title).toBe('Launch a system');
      expect(button.disabled).toBe(false);
      expect(document.querySelector('[data-tour-id="implement-create-task"]')).toBeNull();
      await act(async () => { button.click(); await flushRender(); });
      expect(useArchitectLaunchStore.getState().window).toEqual({ version: undefined });
      expect(setMode).toHaveBeenCalledWith('Implement');
    } finally {
      useArchitectLaunchStore.getState().close();
    }
  });

  it('offers the same launcher from the task panel menu', async () => {
    seedTasks([makeTask('task-1', 'Pending')]);
    useAppStore.setState({ setMode: mock(() => undefined) });
    const { useArchitectLaunchStore } = await import('../../stores/useArchitectLaunchStore');
    useArchitectLaunchStore.getState().close();
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });

    try {
      await act(async () => {
        container!.querySelector('aside')!.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        await flushRender();
      });
      const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      expect(items.map(item => item.textContent?.trim())).toEqual(['Launch a system', 'Manage projects']);
      await act(async () => { items[0].click(); await flushRender(); });
      expect(useArchitectLaunchStore.getState().window).toEqual({ version: undefined });
    } finally {
      useArchitectLaunchStore.getState().close();
    }
  });

  it('renders the compact question badge for awaiting response tasks', async () => {
    seedStores('AwaitingResponse');

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    const indicator = document.body.querySelector(
      '[data-task-status-indicator-state="awaiting_response"]'
    );
    const taskCard = document.body.querySelector('[role="button"][tabindex="0"]');

    expect(indicator).not.toBeNull();
    expect(indicator?.getAttribute('data-task-status-indicator-layout')).toBe('card');
    expect(indicator?.closest('[data-operate-status]')?.getAttribute('data-task-card-badge')).toBe('message-circle-question');
    expect(indicator?.closest('[data-operate-status]')?.className).toContain('bg-blue-500/10');
    expect(taskCard?.querySelector('p')).toBeNull();
    expect(getTaskCardDetails()).toContain('Next: answer the pending request');
  });

  it('renders a spinner only for the streamed task', async () => {
    seedStores('InProgress', { isStreaming: true });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).not.toBeNull();
    expect(document.body.querySelector('[data-task-status-indicator-state="running"]')?.className).toContain('text-sky-400');
    expect(document.body.querySelector('[data-task-status-indicator-state="running"] [data-spinner-icon] .animate-spin')).not.toBeNull();
  });

  it('classifies a streamed task as in progress ahead of a stale waiting status', async () => {
    seedStores('AwaitingResponse', { isStreaming: true });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    await openTaskFilters();
    const inProgressFilter = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.includes('In progress'));

    expect(inProgressFilter?.textContent).toContain('1');
    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).not.toBeNull();
  });

  it('renders a running indicator while the task conversation is preparing', async () => {
    seedStores('InProgress', { runtimePhase: 'preparing' });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).not.toBeNull();
  });

  it('renders a running indicator while the task conversation is compacting', async () => {
    seedStores('InProgress', { compactionPhase: 'compacting' });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).not.toBeNull();
  });

  it('updates the task indicator when compaction starts and finishes after render', async () => {
    seedStores('InProgress');

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="idle_prompt"]')
    ).not.toBeNull();

    await act(async () => {
      useChatStore.setState({
        ...useChatStore.getState(),
        conversationCompactionStatusById: {
          'conversation-1': { phase: 'compacting' },
        } as never,
      });
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).not.toBeNull();

    await act(async () => {
      useChatStore.setState({
        ...useChatStore.getState(),
        conversationCompactionStatusById: {
          'conversation-1': { phase: 'compacted' },
        } as never,
      });
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).toBeNull();
    expect(
      document.body.querySelector('[data-task-status-indicator-state="idle_prompt"]')
    ).not.toBeNull();
  });

  it('runs the task indicator when compaction is linked through task conversation_id', async () => {
    seedTasks([makeTask('task-1', 'InProgress', {
      title: 'Render task status indicator',
      description: 'Check the status marker',
      task_source: 'architect',
      plan_id: 'plan-1',
      plan_title: 'Plan One',
      conversation_id: 'conversation-1',
    })], {
      compactionPhase: 'compacting',
      conversationTaskId: null,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).not.toBeNull();
  });

  it('runs the selected standalone task indicator when compaction has no persisted task link yet', async () => {
    seedTasks([makeTask('task-1', 'InProgress', {
      title: 'Standalone task with stale links',
      description: 'Compaction should still mark it active',
      task_source: 'standalone',
      standalone_kind: 'manual_feature',
      conversation_id: null,
    })], {
      compactionPhase: 'compacting',
      conversationTaskId: null,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).not.toBeNull();
  });

  it('stops the running indicator when task compaction completes', async () => {
    seedStores('InProgress', { compactionPhase: 'compacted' });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).toBeNull();
    expect(
      document.body.querySelector('[data-task-status-indicator-state="idle_prompt"]')
    ).not.toBeNull();
  });

  it('does not mark a task running for another conversation compaction', async () => {
    seedStores('InProgress', {
      compactionPhase: 'compacting',
      compactionConversationId: 'other-conversation',
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="running"]')
    ).toBeNull();
    expect(
      document.body.querySelector('[data-task-status-indicator-state="idle_prompt"]')
    ).not.toBeNull();
  });

  it('shows the project above the task and keeps the plan in its details', async () => {
    seedTasks([
      makeTask('architect-1', 'Pending', {
        title: 'Architect task',
        task_source: 'architect',
        plan_id: '1710000000000',
        plan_title: '1710000000000',
      }),
    ]);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      planSummaries: [
        {
          id: '1710000000000',
          slug: '1710000000000',
          title: '1710000000000',
          label: 'Checkout refresh',
          planKind: 'release',
          status: 'in_progress',
          targetBranch: 'develop',
          projectIds: ['project-1'],
          taskCount: 1,
          completedTaskCount: 0,
          activeTaskCount: 1,
        },
      ] as never,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(getTaskCardProject()).toBe('Project One');
    expect(getTaskCardDetails()).toContain('Checkout refresh');
    expect(getTaskCard()?.querySelector('[data-operate-status]')?.className).toContain('size-9');
    expect(getTaskCard()?.querySelector('[data-task-card-footer]')).toBeNull();
  });

  it.each(['direct', 'feature', 'bugfix', 'hotfix', null])('omits the inherited task classification %s from cards', async (taskKind) => {
    seedTasks([
      makeTask('standalone-1', 'Pending', {
        title: 'Standalone task',
        task_kind: taskKind,
      }),
    ]);

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(getTaskCardProject()).toBe('Project One');
  });

  it('omits the project name when the primary project no longer exists', async () => {
    seedTasks([
      makeTask('orphaned-project', 'Pending', {
        title: 'Task with a removed project',
        project_id: 'removed-project',
        project_ids: ['removed-project'],
      }),
    ]);

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(getTaskCardProject()).toBe('');
    expect(getTaskCard()?.querySelector('h3')?.textContent).toBe('Task with a removed project');
  });

  it('shows only the primary project for a multi-project task', async () => {
    seedTasks([
      makeTask('multi-project', 'Pending', {
        title: 'Multi-project task',
        project_id: 'project-1',
        project_ids: ['project-1', 'project-2'],
        execution_targets: [
          {
            projectId: 'project-1',
            branchName: 'feature/multi-project',
            worktreeKey: 'project-1::feature/multi-project',
          },
          {
            projectId: 'project-2',
            branchName: 'feature/multi-project',
            worktreeKey: 'project-2::feature/multi-project',
          },
        ],
      }),
    ]);
    useAppStore.setState({
      ...useAppStore.getState(),
      projectGroups: [
        {
          id: 'group-1',
          name: 'Project Group',
          isOpen: true,
          projects: [
            makeProject('project-1', '/tmp/project-1', 'Primary Project'),
            makeProject('project-2', '/tmp/project-2', 'Secondary Project'),
          ],
        },
      ],
    });
    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(getTaskCardProject()).toBe('Primary Project');
    expect(document.body.textContent).not.toContain('Secondary Project');
  });

  it('prioritizes dependency blockers in the next action for a waiting multi-project task', async () => {
    seedTasks([
      makeTask('blocked-multi-project', 'AwaitingResponse', {
        title: 'Blocked multi-project task',
        project_ids: ['project-1', 'project-2'],
        is_blocked: true,
        blocked_by: ['Upstream task'],
        blocked_by_task_ids: ['upstream-task'],
        execution_targets: [
          {
            projectId: 'project-1',
            branchName: 'feature/blocked-multi-project',
            worktreeKey: 'project-1::feature/blocked-multi-project',
          },
          {
            projectId: 'project-2',
            branchName: 'feature/blocked-multi-project',
            worktreeKey: 'project-2::feature/blocked-multi-project',
          },
        ],
      }),
    ]);
    useAppStore.setState({
      ...useAppStore.getState(),
      projectGroups: [
        {
          id: 'group-1',
          name: 'Project Group',
          isOpen: true,
          projects: [
            makeProject('project-1', '/tmp/project-1', 'Primary Project'),
            makeProject('project-2', '/tmp/project-2', 'Secondary Project'),
          ],
        },
      ],
    });
    useTaskStore.setState({
      ...useTaskStore.getState(),
      mergeWorkflowRuntimeByTaskId: {
        'blocked-multi-project': {
          taskId: 'blocked-multi-project',
          kind: 'task_completion',
          phase: 'blocked',
          taskStatus: 'AwaitingResponse',
          review: {
            taskId: 'blocked-multi-project',
            title: 'Blocked multi-project task',
            taskSource: 'standalone',
            planId: null,
            planTitle: null,
            targetBranch: 'develop',
          },
          repositories: [],
          blockedRepositories: [],
          message: 'Resolve dependencies first.',
          lastLoadedAt: '2026-09-04T10:00:00.000Z',
        },
      },
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(getTaskCardDetails()).toContain('Next: unblock task dependencies');
    expect(getTaskCardDetails()).not.toContain('answer the pending request');
  });

  it('displays the finalization card in French while retaining its task identity and technical title', async () => {
    frenchFinalization = true;
    const task = makeTask('plan-finalization:plan-1', 'Pending', {
      title: 'Finalize plan: Plan été',
      task_source: 'plan_finalization',
      plan_id: 'plan-1',
      plan_title: 'Plan été',
      assigned_branch: 'develop',
    });
    seedTasks([task]);
    await act(async () => { root?.render(<TaskQueueComponent />); await flushRender(); });
    expect(document.body.textContent).toContain('Finaliser le plan : Plan été');
    expect(document.body.textContent).not.toContain('Finalize plan: Plan été');
    expect(useTaskStore.getState().tasks[0].id).toBe(task.id);
    expect(useTaskStore.getState().tasks[0].title).toBe('Finalize plan: Plan été');
    expect(useTaskStore.getState().tasks[0].task_source).toBe('plan_finalization');
  });

  it('renders the synthetic plan finalization task in the default list', async () => {
    seedTasks([
      makeTask('architect-complete-1', 'Completed', {
        title: 'Architect task',
        task_source: 'architect',
        plan_id: 'plan-1',
        plan_title: 'Checkout refresh',
        sequence_index: 0,
      }),
      makeTask('plan-finalization:plan-1', 'Pending', {
        title: 'Finalize plan: Checkout refresh',
        description: 'Merge the plan branch into the configured development branches or archive the plan.',
        task_source: 'plan_finalization',
        plan_id: 'plan-1',
        plan_title: 'Checkout refresh',
        assigned_branch: 'develop',
        branch_name: 'develop',
        execution_targets: [
          {
            projectId: 'project-1',
            branchName: 'develop',
            targetBranchName: 'develop',
            executionKind: 'repository_root',
            worktreeKey: 'plan-finalization:project-1:project-1',
          },
        ],
        sequence_index: 1,
      }),
    ]);

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(document.body.textContent).not.toContain('Plan ready for validation');
    expect(getTaskCardDetails()).toContain('Plan finalization');
    expect(
      document.body.querySelector('[data-task-status-indicator-state="plan_finalization"]')
    ).not.toBeNull();
  });

  it('keeps drafts without a description identifiable in the compact card', async () => {
    seedTasks([
      makeTask('draft-standalone-1', 'Pending', {
        title: 'Draft standalone task',
        description: '',
        draft: true,
        standalone_kind: 'manual_feature',
        assigned_branch: '',
        branch_name: '',
        execution_targets: [],
      }),
    ]);

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    const taskCard = getTaskCard();

    expect(taskCard?.querySelector('p')).toBeNull();
    expect(getTaskCardProject()).toBe('Project One');
    expect(getTaskCardDetails()).toContain('Draft');
  });

  it('keeps a draft description in its card details', async () => {
    seedTasks([
      makeTask('draft-standalone-1', 'Pending', {
        title: 'Draft standalone task',
        description: 'Describe the feature before kickoff',
        draft: true,
        standalone_kind: 'manual_feature',
        assigned_branch: '',
        branch_name: '',
        execution_targets: [],
      }),
    ]);

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    const taskCard = getTaskCard();
    expect(taskCard?.querySelector('p')).toBeNull();
    expect(taskCard?.getAttribute('title')).toContain('Describe the feature before kickoff');
    expect(getTaskCardDetails()).toContain('Describe the feature before kickoff');
    expect(taskCard?.querySelector('h3')?.title).toBe('Draft standalone task');
  });

  it('renders merge partial progress from the live merge workflow runtime', async () => {
    seedTasks([
      makeTask('task-1', 'Blocked', {
        title: 'Merge blocked task',
      }),
    ]);
    useTaskStore.setState({
      ...useTaskStore.getState(),
      mergeWorkflowRuntimeByTaskId: {
        'task-1': {
          taskId: 'task-1',
          kind: 'task_completion',
          phase: 'partial',
          taskStatus: 'Blocked',
          review: null,
          repositories: [
            {
              id: 'repo-a',
              projectId: 'project-1',
              repoPath: '/tmp/project-1',
              sourceBranchName: 'feature/task-1',
              targetBranchName: 'develop',
              progressState: 'merged',
              hadChangesAtStart: true,
              mergeAppliedAt: '2026-04-23T09:00:00.000Z',
              isClean: true,
              hasChanges: true,
              mergeable: true,
              conflictFiles: [],
              mergeInProgress: false,
              diff: '',
              checkStatus: 'passed',
              blockingKind: null,
              nextAction: null,
              blockingReason: null,
            },
            {
              id: 'repo-b',
              projectId: 'project-1',
              repoPath: '/tmp/project-1',
              sourceBranchName: 'feature/task-1',
              targetBranchName: 'develop',
              progressState: 'blocked',
              hadChangesAtStart: true,
              mergeAppliedAt: null,
              isClean: false,
              hasChanges: true,
              mergeable: false,
              conflictFiles: ['src/conflict.ts'],
              mergeInProgress: false,
              diff: '',
              checkStatus: 'failed',
              blockingKind: 'merge_conflict',
              nextAction: 'resolve_conflicts',
              blockingReason: 'Conflict',
            },
          ],
          blockedRepositories: [],
          message: 'Conflict',
          lastLoadedAt: null,
        },
      } as never,
    });

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="merge_partial"]')
    ).not.toBeNull();
    expect(getTaskCardProgressLabel()).toBeNull();
    expect(getTaskCard()?.querySelectorAll('p')).toHaveLength(0);
    expect(getTaskCardDetails()).toContain(
      'Next: resolve remaining merge blockers'
    );
  });

  it('renders merge partial progress from the persisted task summary after reload', async () => {
    seedTasks([
      makeTask('task-1', 'Blocked', {
        title: 'Persisted merge partial task',
        merge_workflow_summary: {
          kind: 'task_completion',
          phase: 'partial',
          taskStatus: 'Blocked',
          repositoryCount: 2,
          mergedRepositoryCount: 1,
          blockedRepositoryCount: 0,
          unresolvedRepositoryCount: 1,
          updatedAt: '2026-04-23T09:00:00.000Z',
          message: null,
        },
      }),
    ]);

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(
      document.body.querySelector('[data-task-status-indicator-state="merge_partial"]')
    ).not.toBeNull();
    expect(getTaskCardProgressLabel()).toBeNull();
    expect(getTaskCard()?.querySelectorAll('p')).toHaveLength(0);
    expect(getTaskCardDetails()).toContain(
      'Next: continue merge for remaining repositories'
    );
  });

  it('keeps virtual row keys stable when draft and blocked cards are inserted', async () => {
    useViewFilterStore.getState().setImplementShowBlockedTasks(true);
    seedTasks([
      makeTask('ready-1', 'Pending', {
        title: 'Ready task',
        sequence_index: 1,
      }),
    ]);

    await act(async () => {
      root?.render(<TaskQueueComponent />);
      await flushRender();
    });

    expect(getSectionSummaries()).toEqual([]);
    expect(getLastVirtualListKeys()).toEqual([
      'task:ready-1',
    ]);

    await act(async () => {
      useTaskStore.setState({
        ...useTaskStore.getState(),
        tasks: [
          makeTask('draft-1', 'Pending', {
            title: 'Draft feature',
            description: '',
            draft: true,
            standalone_kind: 'manual_feature',
            assigned_branch: '',
            branch_name: '',
            execution_targets: [],
            sequence_index: 0,
          }),
          makeTask('ready-1', 'Pending', {
            title: 'Ready task',
            sequence_index: 1,
          }),
        ] as never,
      });
      await flushRender();
    });

    expect(getSectionSummaries()).toEqual([]);
    expect(getLastVirtualListKeys()).toEqual([
      'task:draft-1',
      'task:ready-1',
    ]);

    await act(async () => {
      useTaskStore.setState({
        ...useTaskStore.getState(),
        tasks: [
          makeTask('draft-1', 'Pending', {
            title: 'Draft feature',
            description: '',
            draft: true,
            standalone_kind: 'manual_feature',
            assigned_branch: '',
            branch_name: '',
            execution_targets: [],
            sequence_index: 0,
          }),
          makeTask('ready-1', 'Blocked', {
            title: 'Blocked task',
            is_blocked: true,
            blocked_by: ['Draft feature'],
            sequence_index: 1,
          }),
          makeTask('done-1', 'Completed', {
            title: 'Completed task',
            sequence_index: 2,
          }),
        ] as never,
      });
      await flushRender();
    });

    expect(getSectionSummaries()).toEqual([]);
    expect(getLastVirtualListKeys()).toEqual([
      'task:draft-1',
      'task:ready-1',
      'task:done-1',
    ]);
  });

});
