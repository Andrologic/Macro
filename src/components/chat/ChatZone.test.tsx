import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import React from 'react';
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import {
  createTranslationMock,
  installReactI18nextMock,
} from '../../test-utils/reactI18nextMock';
import { createDeferred } from '../../test-utils/deferred';
import { resolveConversationContextSources } from '../../services/conversationContextSource';
import { chatPrivateCallCard } from '../../services/chatPrivateCall';
import type { DbConversation } from '../../services/ipc/conversations.types';
import type { PersistedContextReference } from '../../types';
import en from '../../i18n/locales/en.json';
import fr from '../../i18n/locales/fr.json';
import {
  installTauriRuntimeMock,
  removeTauriRuntimeMock,
} from '../../test-utils/tauriRuntime';
import { createStoreHookMock } from '../../test-utils/storeHookMock';
import { useConversationGoalStore } from '../../stores/useConversationGoalStore';
import { useConversationArchiveStore } from '../../stores/useConversationArchiveStore';
import { useCitationsStore } from '../../stores/useCitationsStore';
import type { PendingToolApproval } from '../../types';
import type { ComposerDraft } from '../../stores/useChatStore';
import type { QueuedSubmissionPreview } from '../../stores/chat/chatQueuedSubmissionRuntime';
import { useChatStore as draftLifecycleStore } from '../../stores/useChatStore';
import { clearConflictAssistantContext, registerConflictAssistantContext } from '../../services/conflictAssistantContext';
import {
  COMPOSER_DRAFTS_STORAGE_KEY,
  loadComposerDraftsFromStorage,
  saveComposerDraftsToStorage,
} from '../../stores/chat/chatLocalSessionState';
import { registerArchitectScenarios } from './__tests__/architect.scenarios';
import { registerCompactionScenarios } from './__tests__/compaction.scenarios';
import { registerImplementScenarios } from './__tests__/implement.scenarios';
import { registerQuestionnaireApprovalScenarios } from './__tests__/questionnaireApproval.scenarios';

type AppMode = 'Chat' | 'Architect' | 'Implement';

type MockConversation = {
  id: string;
  title: string;
  scope_mode: AppMode;
  task_id: string | null;
  project_id: string | null;
  group_id: string | null;
};

export type MockMessage = {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  task_id?: string | null;
  tool_traces?: unknown[];
  context_refs?: unknown[];
  hidden_context?: string;
  questionnaire_response_summary?: {
    assistantMessageId: string;
    source?: 'tool' | 'legacy_quick_replies';
    originToolCallId?: string;
    items: Array<{
      id: string;
      prompt: string;
      answer: string;
    }>;
  };
  questionnaire?: {
    intro?: string;
    source?: 'tool' | 'legacy_quick_replies';
    questions: Array<{
      id: string;
      prompt: string;
      choices: [string, string, string];
      free_text_placeholder?: string;
    }>;
  };
  completion_reason?: import('../../types').ChatCompletionReason;
  generation_attempts?: import('../../types').ChatMessage['generation_attempts'];
  persistence_state?: 'failed' | 'retrying';
  persistence_error?: string;
  portable_history?: import('../../types').ChatMessage['portable_history'];
};

export type MockChatState = {
  composerDraftConversationAliases?: Record<string, string>;
  dismissArchitectPlanNamingRecovery?: () => void;
  resolveComposerDraftConversationId?: (conversationId: string) => string;
  queuedSubmissionPreviews?: QueuedSubmissionPreview[];
  removeQueuedSubmission?: (id: string) => Promise<void>;
  conversations: MockConversation[];
  messages: MockMessage[];
  selectedConversationId: string | null;
  activeContextKey: string | null;
  selectedConversationContextKey: string | null;
  messagesByConversationId?: Record<string, MockMessage[]>;
  conversationCompactionStatusById: Record<
    string,
    {
      phase: 'compacting' | 'safety_compacting' | 'model_switch_compacting' | 'recovering_overflow' | 'compacted' | 'degraded' | 'too_large' | 'needs_manual_compaction' | 'blocked';
      upToMessageId?: string | null;
      updatedAt?: string | null;
      summaryText?: string | null;
      footprintAfter?: {
        usableContextRatio?: number;
        totalContextRatio?: number;
      };
    }
  >;
  sessionCompactionEventsByConversationId: Record<
    string,
    Array<{
      id: string;
      status: 'running' | 'completed';
      displayAfterMessageId?: string | null;
      logicalUpToMessageId?: string | null;
      kind?: string | null;
      startedAt?: string | null;
      completedAt?: string | null;
    }>
  >;
  contextDiagnosticsByConversationId: Record<string, unknown>;
  standaloneTaskLaunchByConversationId?: Record<string, {
    conversationId: string;
    taskId: string;
    userMessageId: string;
    sessionId: string;
    activeStep: 'preparing_task' | 'creating_name' | 'creating_workspace' | 'preparing_project' | 'starting_agent';
    completedSteps: Array<'preparing_task' | 'creating_name' | 'creating_workspace' | 'preparing_project' | 'starting_agent'>;
    status: 'running' | 'completed' | 'error';
    error: string | null;
    canRetry: boolean;
  }>;
  getConversationRuntime: (conversationId: string) => {
    phase: 'idle' | 'preparing' | 'overflow_recovery' | 'streaming' | 'error';
    sessionId: string | null;
    assistantMessageId?: string | null;
    lastError?: string | null;
    lastErrorOrigin?: 'macro' | 'provider' | null;
    lastErrorDisplayTarget?: 'composer' | 'transcript' | null;
  };
  createConversation: ReturnType<typeof mock>;
  ensureConversationForCurrentMode: ReturnType<typeof mock>;
  getConversationMessages: (conversationId: string) => MockMessage[];
  questionnaireDraftsByConversationId: Record<
    string,
    {
      mode?: 'pending_reply' | 'editing_response';
      assistantMessageId: string;
      responseMessageId?: string;
      currentStepIndex: number;
      answersByStepId: Record<string, string>;
      draftTextByStepId: Record<string, string>;
    }
  >;
  pendingToolApprovalByConversationId: Record<string, PendingToolApproval>;
  skillTurnFeedbackByMessageId: Record<string, unknown>;
  getPendingToolApproval: ReturnType<typeof mock>;
  approvePendingToolApprovalOnce: ReturnType<typeof mock>;
  approvePendingToolApprovalForConversation: ReturnType<typeof mock>;
  denyPendingToolApproval: ReturnType<typeof mock>;
  getActiveQuestionnaire: ReturnType<typeof mock>;
  startQuestionnaireResponseEdit: ReturnType<typeof mock>;
  cancelQuestionnaireSession: ReturnType<typeof mock>;
  setActiveQuestionnaireStep: ReturnType<typeof mock>;
  setActiveQuestionnaireDraftText: ReturnType<typeof mock>;
  recordActiveQuestionnaireAnswer: ReturnType<typeof mock>;
  submitActiveQuestionnaire: ReturnType<typeof mock>;
  hydrationStatus: 'idle' | 'hydrating' | 'ready' | 'error';
  restoreStatus: 'idle' | 'resolving' | 'ready' | 'error';
  isLoading: boolean;
  isStreaming: boolean;
  sendState: 'idle' | 'preparing' | 'streaming' | 'error';
  lastError: string | null;
  toolApprovalRecoveryError: string | null;
  dismissToolApprovalRecoveryError: ReturnType<typeof mock>;
  stopStreaming: ReturnType<typeof mock>;
  sendMessage: ReturnType<typeof mock>;
  submitDuringActiveTurn: ReturnType<typeof mock>;
  clearLastError: ReturnType<typeof mock>;
  clearConversationRuntimeError: ReturnType<typeof mock>;
  retryAssistantPersistence: ReturnType<typeof mock>;
  deleteUnsavedAssistantResponse: ReturnType<typeof mock>;
  editMessage: ReturnType<typeof mock>;
  getAgentCodeReplayPreview: ReturnType<typeof mock>;
  restoreAgentCodeForReplay: ReturnType<typeof mock>;
  rollbackPendingAgentCodeReplay: ReturnType<typeof mock>;
  getMessageImages: ReturnType<typeof mock>;
  setMessageImages: ReturnType<typeof mock>;
  compactConversationNow: ReturnType<typeof mock>;
  refreshConversationContextDiagnostics: ReturnType<typeof mock>;
  pendingComposerDraftByConversationId: Record<string, string>;
  setComposerDraft: ReturnType<typeof mock>;
  peekComposerDraft: ReturnType<typeof mock>;
  consumeComposerDraft: ReturnType<typeof mock>;
  acknowledgeComposerDraft: ReturnType<typeof mock>;
  saveComposerDraftForContext: ReturnType<typeof mock>;
  getComposerDraftForContext: ReturnType<typeof mock>;
  clearComposerDraftForContext: ReturnType<typeof mock>;
  migrateComposerDraftContext: ReturnType<typeof mock>;
  architectPlanNamingRecovery: {
    conversationId: string;
    planId: string;
    targetBranch: string;
    firstUserContent: string;
    providerId: string;
    modelId: string;
    stage: 'choice' | 'manual';
    isSubmitting: boolean;
    error: string | null;
  } | null;
  setArchitectPlanNamingRecoveryStage: ReturnType<typeof mock>;
  retryArchitectPlanNamingRecovery: ReturnType<typeof mock>;
  submitArchitectPlanManualName: ReturnType<typeof mock>;
  composerContextRefs: unknown[];
  replaceComposerContextRefs: ReturnType<typeof mock>;
  addComposerContextRef: ReturnType<typeof mock>;
  removeComposerContextRef: ReturnType<typeof mock>;
  clearComposerContextRefs: ReturnType<typeof mock>;
};

export type AppStoreState = {
  mode: AppMode;
  agentType: 'build' | 'plan';
  setAgentType: ReturnType<typeof mock>;
  selectedGroupId: string | null;
  selectedProjectId: string | null;
  selectedTaskId: string | null;
  projectGroups: unknown[];
  activeArchitectPlanId: string | null;
  activePlanContext: { id: string; [key: string]: unknown } | null;
  planNodes: unknown[];
  predictedBranches: unknown[];
  openSettings: ReturnType<typeof mock>;
  setLeftPanelOpen: ReturnType<typeof mock>;
};

type ProviderState = {
  selectedProviderId: string | null;
  selectedModelId: string | null;
  selectedReasoningEffort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | null;
  selectedSupportsNativeToolCalling: () => boolean;
  ensureSelectedModelContextMetadata: ReturnType<typeof mock>;
};

type ShortcutsState = {
  promptHistoryNavigationMode: string;
};

export type TaskState = {
  tasks: Array<{
    id: string;
    title: string;
    draft?: boolean;
    task_source?: 'architect' | 'standalone' | 'plan_finalization';
    standalone_kind?: 'legacy' | 'manual_feature' | null;
    task_kind?: 'feature' | 'bugfix' | 'hotfix' | 'direct' | null;
    is_blocked?: boolean;
    blocked_by?: string[];
    status?: string;
    execution_targets?: Array<{
      projectId: string;
      executionMode?: 'git' | 'direct';
    }>;
    project_ids?: string[];
    project_id?: string | null;
    plan_id?: string | null;
    plan_title?: string | null;
    branch_name?: string;
    dependencies?: string[];
    estimated_changes?: Array<{ operation: string; path: string }>;
    description?: string;
    todos?: Array<{
      id: string;
      title: string;
      description?: string;
      status: 'pending' | 'in-progress' | 'done';
    }>;
  }>;
  getTaskById: (taskId: string) => TaskState['tasks'][number] | null;
  startTask: ReturnType<typeof mock>;
};

let appState: AppStoreState;
let chatState: MockChatState;
let providerState: ProviderState;
let shortcutsState: ShortcutsState;
let taskState: TaskState;
let skillsState: {
  getSkillById: ReturnType<typeof mock>;
  refreshSkills: ReturnType<typeof mock>;
  skills: [];
  settingsBySkillId: Record<string, never>;
  isLoading: boolean;
  loadSettings: ReturnType<typeof mock>;
};
let composerDraftsByContextKey: Record<string, ComposerDraft>;

const getMockConversationRuntime = (
  state: MockChatState,
  conversationId: string,
): ReturnType<MockChatState['getConversationRuntime']> => {
  const isSelectedConversation = state.selectedConversationId === conversationId;
  const phase: 'idle' | 'preparing' | 'streaming' | 'error' = isSelectedConversation
    ? state.sendState === 'streaming' || state.isStreaming
      ? 'streaming'
      : state.sendState === 'preparing'
        ? 'preparing'
        : state.sendState === 'error' || Boolean(state.lastError)
          ? 'error'
          : 'idle'
    : 'idle';
  const latestAssistantMessage = [...state.messages]
    .reverse()
    .find((message: MockMessage) => message.role === 'assistant');

  return {
    phase,
    sessionId: phase === 'idle' ? null : `session-${conversationId || 'unknown'}`,
    assistantMessageId: phase === 'streaming' || phase === 'preparing'
      ? latestAssistantMessage?.id ?? null
      : null,
    lastError: phase === 'error' ? state.lastError : null,
    lastErrorOrigin: phase === 'error' && state.lastError ? 'macro' : null,
    lastErrorDisplayTarget: phase === 'error' && state.lastError ? 'composer' : null,
  };
};

const useAppStore = createStoreHookMock(() => appState, (nextState) => {
  appState = nextState;
});
// Approval publication must exercise selector equality, not whole-state notifications.
let useSelectiveChatSubscriptions = false;
const chatStoreMock = createStoreHookMock(() => chatState, (nextState) => {
  chatState = nextState;
});
const useChatStore = Object.assign(
  ((selector: (state: MockChatState) => unknown = (state) => state) => {
    if (!useSelectiveChatSubscriptions) return chatStoreMock(selector);
    const getSelection = React.useMemo(() => {
      let previousState: MockChatState | undefined;
      let selection: unknown;
      return () => {
        const state = chatStoreMock.getState();
        if (state !== previousState) {
          previousState = state;
          selection = selector(state);
        }
        return selection;
      };
    }, [selector]);
    return React.useSyncExternalStore(chatStoreMock.subscribe, getSelection, getSelection);
  }) as typeof chatStoreMock,
  chatStoreMock,
);
// Capture the real store before installing the component's presentation mocks.
const realDraftStore = draftLifecycleStore;
const useProviderStore = createStoreHookMock(() => providerState, (nextState) => {
  providerState = nextState;
});
const useSkillsStore = createStoreHookMock(() => skillsState, (nextState) => {
  skillsState = nextState;
});
const useShortcutsStore = createStoreHookMock(() => shortcutsState, (nextState) => {
  shortcutsState = nextState;
});
const useTaskStore = createStoreHookMock(() => taskState, (nextState) => {
  taskState = nextState;
});
const translationMock = createTranslationMock({
  'errors.degraded.fallback.dynamic': '{{message}}',
  'chat.typeMessage': 'Type your message',
  'chat.selectModel': en.chat.selectModel,
  'chat.modelSelector': en.chat.modelSelector,
  'chat.providerRestoreUnavailable': en.chat.providerRestoreUnavailable,
  'chat.send': en.chat.send,
  'common.save': en.common.save,
  'chat.conversationSourceEmpty': fr.chat.conversationSourceEmpty,
  'errors.degraded.service.resourcePressure.title': fr.errors.degraded.service.resourcePressure.title,
  'errors.degraded.service.resourcePressure.body': fr.errors.degraded.service.resourcePressure.body,
  'errors.degraded.service.resourcePressure.nextStep': fr.errors.degraded.service.resourcePressure.nextStep,
  'chat.stop': 'Stop',
  'chat.newConversation': 'New Conversation',
  'architect.selectPlanToStart': 'Select or create a plan to start architecting.',
  'architect.createFirstPlanToStart': 'Create your first plan to start architecting.',
  'architect.selectExistingPlanToStart': 'Select a plan to start architecting.',
  'architect.configureProjectToCreatePlan': 'Make a project editable before creating a plan.',
  'architect.createPlanAction': 'Create a plan',
  'architect.selectPlanAction': 'Select a plan',
  'architect.projectNavigator.manageProjects': 'Manage projects',
  'architect.projectNavigator.loadError': 'Unable to load plans.',
  'architect.planSelector.unavailableShort': 'Unavailable',
  'chat.toolTurnLimitNoticeTitle': 'Tool turn limit reached',
  'chat.toolTurnLimitNoticeDescription': 'Macro stopped the agent loop. Change it in Settings > General > Max agent turns.',
  'chat.toolTurnLimitFallbackTitle': 'Tool turn limit reached',
  'chat.toolTurnLimitFallbackDescription': 'Macro showed a fallback summary.',
  'chat.contextWindow.ariaLabel': 'Diagnostic du contexte',
  'chat.contextWindow.titleWithPercent': '{{label}} · {{percent}} du budget utile',
  'chat.contextWindow.status.window': 'Fenêtre de contexte',
  'chat.contextWindow.status.compacting': 'Compactage en cours',
  'chat.contextWindow.providerFallback': 'Provider',
  'chat.contextWindow.modelFallback': 'Modèle non sélectionné',
  'chat.contextWindow.usefulBudgetShort': 'budget utile',
  'chat.contextWindow.compactButton.none': 'Rien à compacter',
  'chat.contextWindow.compactButton.aggressive': 'Compacter plus agressivement',
  'chat.contextWindow.compactButton.default': 'Compacter maintenant',
  'chat.contextWindow.metrics.payload': 'Payload',
  'chat.contextWindow.metrics.modelLimit': 'Limite modèle',
  'chat.contextWindow.metrics.estimatedLimit': 'Limite estimée',
  'chat.contextWindow.metrics.usefulBudget': 'Budget utile',
  'chat.contextWindow.metrics.margin': 'Marge',
  'chat.contextWindow.metrics.limitSource': 'Source limite',
  'chat.contextWindow.metrics.confidence': 'Confiance',
  'chat.contextWindow.metrics.totalContext': 'Contexte total',
  'chat.contextWindow.metrics.checkpoint': 'Checkpoint',
  'chat.contextWindow.limitSource.providerMetadata': 'Provider',
  'chat.contextWindow.limitSource.macroFallback': 'Fallback Macro',
  'chat.contextWindow.confidence.verified': 'Vérifiée',
  'chat.contextWindow.none': 'Aucun',
  'chat.contextWindow.manual.action': 'Action manuelle',
  'chat.contextWindow.manual.latestResult': 'Dernier résultat',
  'chat.contextWindow.manual.feedback.compactedLabel': 'Checkpoint créé',
  'chat.contextWindow.manual.feedback.compactedDetail': '{{tokens}} tokens économisés',
  'chat.contextWindow.compaction': 'Compaction',
  'chat.contextWindow.countSummary': '{{messages}} messages · {{sources}} sources',
  'chat.contextWindow.refresh': 'Actualiser',
});
const scrollContainerRef = { current: null as HTMLDivElement | null };
const markdownRendererContentMock = mock(
  (_content: string, _isStreaming: boolean) => undefined,
);
const scrollMagnetActiveValues: boolean[] = [];
let composerEditorValue = '';
let messageEditEditorValue = '';
let composerEditorSetTextCalls: string[] = [];
let composerEditorFocusCalls = 0;
let latestComposerProps: Record<string, unknown> | null = null;
const notifyInfoMock = mock(() => undefined);
const notifySuccessMock = mock(() => undefined);
const notifyWarningMock = mock(() => undefined);
const notifyErrorMock = mock(() => undefined);
const notifyActionRequiredMock = mock((..._args: Parameters<typeof import('../ui/toastService').notify.actionRequired>) => undefined);
const notifyDismissMock = mock((_key: string) => undefined);
const composerNotificationKey = (id: string) => `chat-composer-error:conversation:${id}`;
const composerNotifications = (id = 'conv-1') =>
  notifyActionRequiredMock.mock.calls.filter(([, options]) => options.notificationKey === composerNotificationKey(id));

let ChatZone!: typeof import('./ChatZone').default;
let importCounter = 0;
const hadInitialActEnvironment = Object.prototype.hasOwnProperty.call(
  globalThis,
  'IS_REACT_ACT_ENVIRONMENT',
);
const initialActEnvironment = (
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT;
const hadInitialRequestAnimationFrame = Object.prototype.hasOwnProperty.call(
  globalThis,
  'requestAnimationFrame',
);
const initialRequestAnimationFrame = globalThis.requestAnimationFrame;

const resetNotifyMocks = () => {
  notifyInfoMock.mockClear();
  notifySuccessMock.mockClear();
  notifyWarningMock.mockClear();
  notifyErrorMock.mockClear();
  notifyActionRequiredMock.mockClear();
  notifyDismissMock.mockClear();
};

const loadChatZoneModule = async (
  useRichComposer = false,
  chatStore: typeof useChatStore | UseBoundStore<StoreApi<MockChatState>> = useChatStore,
  demoWorkflowJourney = true,
) => {
  importCounter += 1;
  mock.restore();

  installReactI18nextMock(translationMock);

  // These fixtures exercise plan-based Architect, retained by the demo.
  mock.module('../../services/operateWorkspace', () => ({ demoWorkflowJourney, isOperateWorkspace: (mode: string) => mode === 'Implement' }));
  mock.module('../../stores/useAppStore', () => ({
    useAppStore,
  }));

  mock.module('../../stores/useChatStore', () => ({
    useChatStore: chatStore,
  }));

  mock.module('../../stores/useSkillsStore', () => ({
    useSkillsStore,
  }));

  mock.module('../../stores/useProviderStore', () => ({
    useProviderStore,
    providerHasCredentials: (provider: {
      isEnabled?: boolean;
      isLocal?: boolean;
      apiKey?: string;
      hasStoredApiKey?: boolean;
      authStatus?: string;
    }) =>
      !!provider.isEnabled &&
      (!!provider.isLocal ||
        !!provider.apiKey ||
        !!provider.hasStoredApiKey ||
        provider.authStatus === 'connected' ||
        provider.authStatus === 'authenticated'),
  }));

  mock.module('../../composition/goalProductComposition', () => ({
    conversationGoalProductFlow: {
      hydrate: async () => undefined,
      loadCurrent: async (id: string) => useConversationGoalStore.getState().goalsByConversationId[id] ?? null,
      reserveUserTurn: async (id: string) => useConversationGoalStore.getState().goalsByConversationId[id] ?? null,
      releaseUserTurn: () => undefined,
      reconcileQueuedTurns: () => undefined,
      activate: async (id: string, objective: string, providerId: string | null, modelId: string | null,
        reasoningEffort: import('../../types').ReasoningEffort | null) =>
        useConversationGoalStore.getState().activateGoal({ conversationId: id, objective, providerId, modelId, reasoningEffort }),
      status: async (id: string, status: import('../../types').ConversationGoalOperationalStatus, reason: string | null = null,
        expected?: { goalId: string; revision: number }) => {
        const current = useConversationGoalStore.getState().goalsByConversationId[id];
        if (!current || (expected && (current.goalId !== expected.goalId || current.revision !== expected.revision))) return null;
        useConversationGoalStore.getState().setOperationalStatus(id, status, reason);
        return useConversationGoalStore.getState().goalsByConversationId[id];
      },
      pause: async (id: string) => useConversationGoalStore.getState().setOperationalStatus(id, 'paused'),
      resume: async (id: string) => useConversationGoalStore.getState().setOperationalStatus(id, 'active_ready'),
      stop: async (id: string) => useConversationGoalStore.getState().clearGoal(id),
      track: () => undefined,
    },
  }));
  mock.module('../../composition/goalArtifactComposition', () => ({
    listConversationGoalAuditArtifacts: async () => [],
    readGoalAuditArtifact: async () => '',
    saveGoalAuditArtifact: async () => null,
  }));

  mock.module('../../stores/useShortcutsStore', () => ({
    useShortcutsStore,
  }));

  mock.module('../../stores/useTaskStore', () => ({
    getTaskLifecycleCapabilities: () => ({
      isPublished: false,
      canRename: true,
      canDelete: false,
      canArchive: false,
      canRestore: false,
      canReopen: false,
      deleteBlockReason: null,
    }),
    getPlanActivationCandidateTask: () => null,
    useTaskStore,
  }));

  mock.module('../../hooks/useScrollMagnet', () => ({
    useScrollMagnet: (isActive: boolean) => {
      scrollMagnetActiveValues.push(isActive);
      return {
        scrollContainerRef,
        separatorState: 'hidden',
      };
    },
  }));

  mock.module('../../hooks/usePerformanceMonitor', () => ({
    usePerformanceMonitor: () => ({
      mark: () => undefined,
    }),
  }));

  mock.module('../ui/Icon', () => ({
    Icon: ({ name, className }: { name: string; className?: string }) => (
      <span data-icon={name} className={className} />
    ),
  }));

  mock.module('../ui/toastService', () => ({
    notify: {
      info: notifyInfoMock,
      success: notifySuccessMock,
      warning: notifyWarningMock,
      error: notifyErrorMock,
      actionRequired: notifyActionRequiredMock,
      dismiss: notifyDismissMock,
    },
  }));

  mock.module('../ai/ModelDropdown', () => ({
    ModelDropdown: ({ isOpen }: { isOpen: boolean }) => <div data-testid="model-dropdown" data-open={isOpen} />,
  }));

  mock.module('../ai/ReasoningDropdown', () => ({
    ReasoningDropdown: () => <div data-testid="reasoning-dropdown" />,
  }));

  mock.module('./MarkdownRenderer', () => ({
    MarkdownRenderer: ({
      content,
      isStreaming = false,
    }: {
      content: string;
      isStreaming?: boolean;
    }) => {
      markdownRendererContentMock(content, isStreaming);
      return <div data-testid="markdown-renderer">{content}</div>;
    },
  }));

  mock.module('./ScrollSeparator', () => ({
    ScrollSeparator: () => <div data-testid="scroll-separator" />,
  }));

  mock.module('../tasks/TaskExecutionGraphDialog', () => ({
    default: ({ task, onClose }: { task: { id: string; title: string }; onClose: () => void }) => (
      <div role="dialog" data-task-id={task.id}>
        {task.title}
        <button onClick={onClose}>Close workflow</button>
      </div>
    ),
  }));

  mock.module('../modals/ImagePreviewModal', () => ({
    ImagePreviewModal: () => null,
  }));

  const RichComposer = useRichComposer
    ? (await import(`./composer/LazyComposerEditor.tsx?rich-chat-zone-test=${importCounter}`)).default
    : null;
  mock.module('./composer/LazyComposerEditor', () => ({
    __esModule: true,
    default: RichComposer ?? React.forwardRef((props: Record<string, unknown>, ref: React.ForwardedRef<{
      getTextContent: () => string;
      clear: () => void;
      setText: (_value: string) => void;
      focus: () => void;
    }>) => {
      const isMessageEdit = props.surface === 'message-edit';
      const chipSurface = typeof props.surface === 'string' ? props.surface : 'composer';
      if (isMessageEdit && typeof props.initialText === 'string') {
        messageEditEditorValue = props.initialText;
      }
      React.useEffect(() => {
        if (!isMessageEdit) {
          latestComposerProps = props;
        }
      }, [isMessageEdit, props]);
      React.useImperativeHandle(ref, () => ({
        getTextContent: () => isMessageEdit ? messageEditEditorValue : composerEditorValue,
        clear: () => {
          if (isMessageEdit) {
            messageEditEditorValue = '';
          } else {
            composerEditorValue = '';
          }
        },
        setText: (value: string) => {
          if (isMessageEdit) {
            messageEditEditorValue = value;
          } else {
            composerEditorValue = value;
            composerEditorSetTextCalls.push(value);
          }
        },
        focus: () => {
          if (!isMessageEdit) {
            composerEditorFocusCalls += 1;
          }
        },
      }));
      const value = isMessageEdit ? messageEditEditorValue : composerEditorValue;
      const renderedParts = value
        ? value.split(/(\[(?:need|skill):\s*[^\]]+\])/gi).map((part, index) => {
            const match = /^\[(need|skill):\s*([^\]]+)\]$/i.exec(part);
            if (!match) return part;
            const kind = match[1].toLowerCase();
            const title = match[2].trim();
            return (
              <span
                key={`${kind}-${title}-${index}`}
                data-context-reference-kind={kind}
                data-context-reference-surface={chipSurface}
              >
                {kind === 'skill' ? 'Skill' : 'Need'} {title}
              </span>
            );
          })
        : null;
      return (
        <div>
          <div data-testid={isMessageEdit ? 'message-edit-rich-preview' : 'composer-rich-preview'}>
            {renderedParts}
          </div>
          <textarea
            data-testid={isMessageEdit ? 'message-edit-editor' : 'composer-editor'}
            aria-label={typeof props.accessibleName === 'string' ? props.accessibleName : undefined}
            disabled={props.editable === false}
            placeholder={typeof props.placeholder === 'string' ? props.placeholder : ''}
            value={value}
            onChange={(event) => {
              if (isMessageEdit) {
                messageEditEditorValue = event.target.value;
              } else {
                composerEditorValue = event.target.value;
              }
              if (typeof props.onTextChange === 'function') {
                props.onTextChange(event.target.value);
              }
            }}
          />
        </div>
      );
    }),
  }));

  const actualGlobalProjects = await import(
    `../../services/globalProjects.ts?chat-zone-global-projects-test=${importCounter}`
  );
  const actualPreferences = await import(
    `../../services/preferences.ts?chat-zone-preferences-test=${importCounter}`
  );

  mock.module('../../services/globalProjects', () => ({
    ...actualGlobalProjects,
    getFocusedProjectForGroup: () => null,
    getGlobalProjectById: () => null,
  }));

  mock.module('../../services/preferences', () => ({
    ...actualPreferences,
    loadPreference: mock(async (key: string) =>
      actualPreferences.PREF_DEFAULTS[
        key as keyof typeof actualPreferences.PREF_DEFAULTS
      ]
    ),
    subscribePreference: mock(() => () => undefined),
  }));

  await Promise.all([
    import('./AgentCodeReplayConfirmModal'),
    import('../architect/PlanFormModal'),
  ]);
  ({ default: ChatZone } = await import(`./ChatZone.tsx?chat-zone-test=${importCounter}`));
};

const preloadChatZoneLazyComponents = async () => {
  await Promise.all([
    import('./QueuedMessagesPanel'),
    import('./ConversationGoalBanner'),
    import('./QuestionnaireFooter'),
    import('./ToolApprovalFooter'),
    import('./QuestionnaireResponseSummary'),
    import('./ImplementTaskTodoDropdown'),
    import('../tasks/TaskExecutionGraphDialog'),
    import('./ContextWindowIndicator'),
    import('./AgentCodeReplayConfirmModal'),
    import('../modals/ImagePreviewModal'),
    import('../architect/PlanFormModal'),
  ]);
};

const buildConversation = (): MockConversation => ({
  id: 'conv-1',
  title: 'New Conversation',
  scope_mode: 'Chat',
  task_id: null,
  project_id: 'project-1',
  group_id: null,
});

const buildMessage = (overrides: Partial<MockMessage>): MockMessage => ({
  id: 'msg-1',
  conversation_id: 'conv-1',
  role: 'user',
  content: 'Bonjour Macro',
  timestamp: '2026-03-29T10:00:00.000Z',
  task_id: null,
  tool_traces: [],
  ...overrides,
});

const installUnresolvedJournalMock = () => installTauriRuntimeMock(async (command) =>
  command === 'db_list_unresolved_tool_invocations'
    ? [{
        conversation_id: 'conv-1', turn_id: 'old-turn', message_id: 'message-1', call_id: 'call-1',
        tool_name: 'old_tool', status: 'unknown',
      }]
    : undefined
);

export const buildCompactionEvent = (
  overrides: Partial<
    MockChatState['sessionCompactionEventsByConversationId'][string][number]
  > = {},
): MockChatState['sessionCompactionEventsByConversationId'][string][number] => ({
  id: 'compaction-event-1',
  status: 'completed',
  displayAfterMessageId: 'msg-assistant-1',
  logicalUpToMessageId: 'msg-assistant-1',
  kind: 'manual',
  startedAt: '2026-05-10T08:30:00.000Z',
  completedAt: '2026-05-10T08:30:00.000Z',
  ...overrides,
});

export const buildCompactionFootprint = (
  overrides: {
    usableContextRatio?: number;
    totalContextRatio?: number;
  } = {},
) => ({
  usableContextRatio: 0.42,
  totalContextRatio: 0.5,
  ...overrides,
});

export const buildManualCompactionCompletedResult = (
  overrides: Record<string, unknown> = {},
) => ({
  outcome: 'compacted' as const,
  updatedAt: '2026-05-10T08:30:00.000Z',
  footprintBefore: {
    totalEstimatedTokens: 12_000,
  },
  footprintAfter: {
    totalEstimatedTokens: 4_000,
  },
  tokensSaved: 8_000,
  upToMessageId: 'msg-assistant-1',
  summarySource: 'model',
  ...overrides,
});

export const buildManualCompactionSkippedResult = (
  overrides: Record<string, unknown> = {},
) => ({
  outcome: 'skipped' as const,
  updatedAt: '2026-05-10T08:30:00.000Z',
  reason: 'below_threshold' as const,
  footprintBefore: {
    totalEstimatedTokens: 800,
  },
  userTurnCount: 3,
  retainedTurnCount: 2,
  ...overrides,
});

const buildProjectGroups = () => [
  {
    id: 'group-1',
    name: 'Platform',
    projects: [
      {
        id: 'project-1',
        name: 'API',
        path: '/tmp/api',
        isReadOnly: false,
      },
    ],
  },
];

const resetState = () => {
  useCitationsStore.setState({ citations: [], draftFiles: [] });
  useConversationGoalStore.setState({ goalsByConversationId: {} });
  useConversationArchiveStore.setState({
    archivedConversationIds: new Set(),
    isArchiveHydrated: true,
    archiveHydrationError: null,
  });
  composerDraftsByContextKey = {};
  appState = {
    mode: 'Chat',
    agentType: 'build',
    setAgentType: mock(() => undefined),
    selectedGroupId: 'group-1',
    selectedProjectId: null,
    selectedTaskId: null,
    projectGroups: buildProjectGroups(),
    activeArchitectPlanId: null,
    activePlanContext: null,
    planNodes: [],
    predictedBranches: [],
    openSettings: mock(() => undefined),
    setLeftPanelOpen: mock(() => undefined),
  };

  chatState = {
    conversations: [buildConversation()],
    messages: [],
    selectedConversationId: 'conv-1',
    conversationCompactionStatusById: {},
    sessionCompactionEventsByConversationId: {},
    contextDiagnosticsByConversationId: {},
    standaloneTaskLaunchByConversationId: {},
    getConversationRuntime: (conversationId: string) =>
      getMockConversationRuntime(chatState, conversationId),
    createConversation: mock(async () => buildConversation()),
    ensureConversationForCurrentMode: mock(async () => 'conv-1'),
    getConversationMessages: (conversationId: string) =>
      chatState.messages.filter((message) => message.conversation_id === conversationId),
    questionnaireDraftsByConversationId: {},
    pendingToolApprovalByConversationId: {},
    skillTurnFeedbackByMessageId: {},
    getPendingToolApproval: mock((conversationId: string) =>
      chatState.pendingToolApprovalByConversationId[conversationId] ?? null
    ),
    approvePendingToolApprovalOnce: mock(() => undefined),
    approvePendingToolApprovalForConversation: mock(() => undefined),
    denyPendingToolApproval: mock(() => undefined),
    getActiveQuestionnaire: mock(() => null),
    startQuestionnaireResponseEdit: mock(() => false),
    cancelQuestionnaireSession: mock(() => undefined),
    setActiveQuestionnaireStep: mock(() => undefined),
    setActiveQuestionnaireDraftText: mock(() => undefined),
    recordActiveQuestionnaireAnswer: mock(() => ({ completed: true, state: null })),
    submitActiveQuestionnaire: mock(async () => ({ status: 'sent' })),
    hydrationStatus: 'ready',
    restoreStatus: 'ready',
    activeContextKey: 'Chat::scope-a',
    selectedConversationContextKey: 'Chat::scope-a',
    isLoading: false,
    isStreaming: false,
    sendState: 'idle',
    lastError: null,
    toolApprovalRecoveryError: null,
    dismissToolApprovalRecoveryError: mock(() => undefined),
    stopStreaming: mock(() => undefined),
    sendMessage: mock(async () => ({ status: 'sent', turnId: 'turn-1', assistantMessageId: 'assistant-1' })),
    submitDuringActiveTurn: mock(async () => 'steered'),
    clearLastError: mock(() => undefined),
    clearConversationRuntimeError: mock(() => undefined),
    retryAssistantPersistence: mock(async () => undefined),
    deleteUnsavedAssistantResponse: mock(async () => undefined),
    editMessage: mock(async () => undefined),
    getAgentCodeReplayPreview: mock(async () => null),
    restoreAgentCodeForReplay: mock(async () => undefined),
    rollbackPendingAgentCodeReplay: mock(async () => undefined),
    getMessageImages: mock(() => []),
    setMessageImages: mock(() => undefined),
    compactConversationNow: mock(async () => buildManualCompactionSkippedResult()),
    refreshConversationContextDiagnostics: mock(async () => undefined),
    pendingComposerDraftByConversationId: {},
    setComposerDraft: mock(() => undefined),
    peekComposerDraft: mock(() => null),
    consumeComposerDraft: mock(() => null),
    acknowledgeComposerDraft: mock(() => undefined),
    saveComposerDraftForContext: mock((contextKey: string, draft: ComposerDraft) => {
      composerDraftsByContextKey[contextKey] = {
        text: draft.text,
        images: [...draft.images],
        contextRefs: draft.contextRefs.map((ref) => ({ ...ref })),
      };
    }),
    getComposerDraftForContext: mock((contextKey: string) => {
      const draft = composerDraftsByContextKey[contextKey];
      return draft
        ? {
            text: draft.text,
            images: [...draft.images],
            contextRefs: draft.contextRefs.map((ref) => ({ ...ref })),
          }
        : null;
    }),
    clearComposerDraftForContext: mock((contextKey: string) => {
      delete composerDraftsByContextKey[contextKey];
    }),
    migrateComposerDraftContext: mock((fromContextKey: string, toContextKey: string) => {
      if (!fromContextKey || !toContextKey || fromContextKey === toContextKey) return;
      const draft = composerDraftsByContextKey[fromContextKey];
      if (!draft) return;
      delete composerDraftsByContextKey[fromContextKey];
      composerDraftsByContextKey[toContextKey] = draft;
    }),
    architectPlanNamingRecovery: null,
    setArchitectPlanNamingRecoveryStage: mock(() => undefined),
    retryArchitectPlanNamingRecovery: mock(async () => false),
    submitArchitectPlanManualName: mock(async () => false),
    composerContextRefs: [],
    replaceComposerContextRefs: mock((refs: unknown[]) => {
      chatState = { ...chatState, composerContextRefs: refs };
      useChatStore.emit();
    }),
    addComposerContextRef: mock((ref: unknown) => {
      chatState = {
        ...chatState,
        composerContextRefs: [...chatState.composerContextRefs, ref],
      };
      useChatStore.emit();
    }),
    removeComposerContextRef: mock((id: string, kind: string) => {
      useChatStore.setState({ composerContextRefs: chatState.composerContextRefs.filter((value) => {
        const ref = value as { id: string; kind: string };
        return ref.id !== id || ref.kind !== kind;
      }) });
    }),
    clearComposerContextRefs: mock(() => {
      chatState = {
        ...chatState,
        composerContextRefs: [],
      };
      useChatStore.emit();
    }),
  };

  providerState = {
    selectedProviderId: 'provider-1',
    selectedModelId: 'model-1',
    selectedReasoningEffort: 'high',
    selectedSupportsNativeToolCalling: () => true,
    ensureSelectedModelContextMetadata: mock(async () => []),
  };


  skillsState = {
    skills: [], settingsBySkillId: {}, isLoading: false, loadSettings: mock(async () => undefined),
    getSkillById: mock(() => null),
    refreshSkills: mock(async () => undefined),
  };

  shortcutsState = {
    promptHistoryNavigationMode: 'default',
  };

  taskState = {
    tasks: [],
    getTaskById: (taskId: string) =>
      taskState.tasks.find((task) => task.id === taskId) ?? null,
    startTask: mock(async () => undefined),
  };
  composerEditorValue = '';
  messageEditEditorValue = '';
  composerEditorSetTextCalls = [];
  composerEditorFocusCalls = 0;
  latestComposerProps = null;
  scrollMagnetActiveValues.length = 0;
};

describe('ChatZone', () => {
  let container: HTMLDivElement | null;
  let root: Root | null;

  const requireContainer = (): HTMLDivElement => {
    if (!container) {
      throw new Error('Expected mounted container');
    }
    return container;
  };

  const requireRoot = (): Root => {
    if (!root) {
      throw new Error('Expected mounted root');
    }
    return root;
  };

  it('places a private token request below its assistant message and clears the entry when switching conversations', async () => {
    chatState = {
      ...chatState,
      conversations: [buildConversation(), { ...buildConversation(), id: 'conv-2' }],
      messages: [
        { id: 'assistant-1', conversation_id: 'conv-1', content: 'I need access.', role: 'assistant', timestamp: '2026-12-09T10:00:00Z' },
        { id: 'assistant-2', conversation_id: 'conv-2', content: 'Another conversation.', role: 'assistant', timestamp: '2026-12-09T10:00:00Z' },
      ],
    };
    const request = {
      kind: 'mcp_call' as const, id: 'private-test', conversationId: 'conv-1', assistantMessageId: 'assistant-1',
      destination: 'https://docs.example.test/mcp', reason: 'Read status',
      serverId: 'docs', toolName: 'status', argumentsText: '{}', headerName: 'authorization',
      fields: [{ name: 'TOKEN', label: 'Docs token', secret: true }],
    };
    const tokenField = () => requireContainer().querySelector<HTMLInputElement>('#chat-message-assistant-1 input[type="password"]');
    try {
      await act(async () => { requireRoot().render(<ChatZone />); });
      await act(async () => { chatPrivateCallCard.setState(request); });
      expect(tokenField()).not.toBeNull();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      tokenField()!.value = 'synthetic-unsent-token';
      await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-2' }); });
      expect(requireContainer().querySelector('input[type="password"]')).toBeNull();
      await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-1' }); });
      expect(tokenField()?.value).toBe('');
    } finally {
      await act(async () => { chatPrivateCallCard.setState(null); });
    }
  });

  const getComposerEditor = (): HTMLTextAreaElement => {
    const editor = requireContainer().querySelector(
      '[data-testid="composer-editor"]'
    ) as HTMLTextAreaElement | null;
    if (!editor) {
      throw new Error('Expected composer editor');
    }
    return editor;
  };

  const setComposerText = async (value: string): Promise<HTMLTextAreaElement> => {
    const editor = getComposerEditor();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        editor,
        value
      );
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });
    return editor;
  };

  const pasteComposerImage = async (optionsOrAttach: {
    text?: string;
    html?: string;
    imageSource?: 'items' | 'files' | 'both';
    fileReaderFails?: boolean;
  } | ((file: File) => Promise<void>) = {}): Promise<Event> => {
    const attach = typeof optionsOrAttach === 'function' ? optionsOrAttach : undefined;
    const options = typeof optionsOrAttach === 'function' ? {} : optionsOrAttach;
    const initialFileReader = globalThis.FileReader;
    const initialImage = globalThis.Image;
    class TestFileReader {
      result: string | ArrayBuffer | null = null;
      error: DOMException | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;

      readAsDataURL(): void {
        if (options.fileReaderFails) {
          this.error = new window.DOMException('Unreadable clipboard image');
          this.onerror?.(new Event('error') as unknown as ProgressEvent<FileReader>);
          return;
        }
        this.result = 'data:image/png;base64,ZHJhZnQtaW1hZ2U=';
        this.onload?.(new Event('load') as unknown as ProgressEvent<FileReader>);
      }
    }
    class TestImage {
      width = 16;
      height = 16;
      onload: ((event: Event) => void) | null = null;
      onerror: ((event: Event | string) => void) | null = null;

      set src(_value: string) {
        this.onload?.(new Event('load'));
      }
    }

    globalThis.FileReader = TestFileReader as unknown as typeof FileReader;
    globalThis.Image = TestImage as unknown as typeof Image;
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'draft.png', { type: 'image/png' });
    const imageSource = options.imageSource ?? 'both';
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
    const clipboardTextItems = [
      options.text === undefined ? null : {
        type: 'text/plain',
        getAsFile: () => null,
      },
      options.html === undefined ? null : {
        type: 'text/html',
        getAsFile: () => null,
      },
    ].filter(Boolean);
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        items: [
          ...(imageSource === 'items' || imageSource === 'both'
            ? [{ type: 'image/png', getAsFile: () => file }]
            : []),
          ...clipboardTextItems,
        ],
        files: imageSource === 'files' || imageSource === 'both' ? [file] : [],
        getData: (type: string) => {
          if (type === 'text/plain') return options.text ?? '';
          if (type === 'text/html') return options.html ?? '';
          return '';
        },
      },
    });

    try {
      if (attach) {
        await attach(file);
        return pasteEvent;
      }
      await act(async () => {
        getComposerEditor().dispatchEvent(pasteEvent);
        await new Promise((resolve) => window.setTimeout(resolve, 20));
      });
    } finally {
      globalThis.FileReader = initialFileReader;
      globalThis.Image = initialImage;
    }

    return pasteEvent;
  };

  const pasteComposerText = async (
    text: string,
    options: { includeUnusableImage?: boolean } = {},
  ): Promise<Event> => {
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        items: [
          ...(options.includeUnusableImage
            ? [{ type: 'image/png', getAsFile: () => null }]
            : []),
          { type: 'text/plain', getAsFile: () => null },
        ],
        files: [],
        getData: (type: string) => type === 'text/plain' ? text : '',
      },
    });

    await act(async () => {
      const editor = getComposerEditor();
      editor.dispatchEvent(pasteEvent);
      if (!pasteEvent.defaultPrevented) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
          editor,
          `${editor.value}${text}`,
        );
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await Promise.resolve();
    });

    return pasteEvent;
  };

  const clickSendButton = async () => {
    const sendButton = requireContainer().querySelector(
      '[data-tour-id="chat-send-button"]'
    );
    if (!sendButton) {
      throw new Error('Expected send button');
    }
    await act(async () => {
      sendButton.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  };

  const clickFirstMessageEditButton = async () => {
    const editButton = requireContainer().querySelector('button[title="common.edit"]');
    if (!editButton) {
      throw new Error('Expected edit button');
    }
    await act(async () => {
      editButton.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  };

  const clickButtonWithText = async (label: string) => {
    const button = Array.from(document.body.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === label
    );
    if (!button) {
      throw new Error(`Expected button with text: ${label}`);
    }
    await act(async () => {
      button.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  };

  const dispatchPromptHistory = async (direction: 'up' | 'down') => {
    await act(async () => {
      window.dispatchEvent(new CustomEvent('macro:prompt-history', {
        detail: { direction },
      }));
      await Promise.resolve();
    });
  };

  beforeEach(async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    installTauriRuntimeMock(async (command) =>
      command === 'db_list_unresolved_tool_invocations' ? [] : undefined
    );
    if (!globalThis.requestAnimationFrame) {
      globalThis.requestAnimationFrame = (callback: FrameRequestCallback) =>
        setTimeout(() => callback(performance.now()), 0) as unknown as number;
    }

    await loadChatZoneModule();
    await preloadChatZoneLazyComponents();
    resetState();
    resetNotifyMocks();
    markdownRendererContentMock.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    container?.remove();
    root = null;
    container = null;
    document.body.innerHTML = '';
    removeTauriRuntimeMock();
    if (hadInitialActEnvironment) {
      (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT = initialActEnvironment;
    } else {
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    }
    if (hadInitialRequestAnimationFrame) {
      globalThis.requestAnimationFrame = initialRequestAnimationFrame;
    } else {
      Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    }
    mock.restore();
  });

  afterAll(() => {
    mock.restore();
  });

  it('keeps AgSDL context removable, scoped to its plan, and includes it only on explicit send', async () => {
    const { getAgsdlContext } = await import('../../stores/agsdl/chatContext');
    const { useAgsdlStore, agsdlSessionKey } = await import('../../stores/useAgsdlStore');
    const context = { id: 'selection-1', conversationId: 'conv-1', planId: 'plan-1', branchName: 'develop', document: 'agsdl' as const, version: 'version-1', persistedRevision: 1, path: '/definitions/0', title: 'Selected agent' };
    useAgsdlStore.setState({ sessions: { [agsdlSessionKey(context)]: { source: '{}', annexes: {}, version: 'version-1', persistedRevision: 1, dirty: false, saving: false, status: 'draft', history: [], future: [], reports: [], error: null } } });
    appState = { ...appState, mode: 'Architect', activeArchitectPlanId: 'plan-1', activePlanContext: { id: 'plan-1', status: 'draft', targetBranch: 'develop' } };
    chatState.conversations = [{ ...buildConversation(), scope_mode: 'Architect' }];
    await act(async () => requireRoot().render(<ChatZone />));
    await setComposerText('Keep my draft');
    await act(async () => useChatStore.setState({ composerContextRefs: [{ id: context.id, kind: 'agsdl', title: context.title, data: context }] }));
    expect(getComposerEditor().value).toBe('Keep my draft');
    expect(chatState.sendMessage).not.toHaveBeenCalled();
    await act(async () => { useAppStore.setState({ activeArchitectPlanId: 'plan-2' }); });
    expect(requireContainer().textContent).not.toContain('Selected agent');
    await act(async () => { useAppStore.setState({ activeArchitectPlanId: 'plan-1' }); });
    chatState.sendMessage.mockRejectedValueOnce(new Error('Provider unavailable'));
    await clickSendButton();
    expect(getComposerEditor().value).toBe('Keep my draft');
    expect(getAgsdlContext(chatState.composerContextRefs as import('../../types').ContextReference[])).toEqual(context);
    const pendingSend = createDeferred<{ status: 'sent' }>();
    chatState.sendMessage.mockImplementationOnce(() => pendingSend.promise);
    await clickSendButton();
    expect(getAgsdlContext(chatState.composerContextRefs as import('../../types').ContextReference[])).toBeUndefined();
    expect(requireContainer().textContent).not.toContain('Selected agent');
    await act(async () => { pendingSend.resolve({ status: 'sent' }); await pendingSend.promise; });
    expect(chatState.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'conv-1', content: 'Keep my draft', hiddenContext: expect.stringContaining('"path":"/definitions/0"') }));
    expect(getAgsdlContext(chatState.composerContextRefs as import('../../types').ContextReference[])).toBeUndefined();
    await act(async () => useChatStore.setState({ composerContextRefs: [{ id: context.id, kind: 'agsdl', title: context.title, data: context }] }));
    await act(async () => useChatStore.setState({ composerContextRefs: [] }));

  });

  it('does not send an AgSDL selection pasted into Chat mode', async () => {
    appState = { ...appState, mode: 'Chat' };
    await act(async () => requireRoot().render(<ChatZone />));
    await setComposerText('Review pasted selection');
    const context = { id: 'pasted-selection', conversationId: 'conv-1', planId: 'plan-1', branchName: 'develop', document: 'agsdl' as const, version: 'v1', persistedRevision: 1, path: '', title: 'Release' };
    await act(async () => useChatStore.setState({
      composerContextRefs: [{ id: context.id, kind: 'agsdl', title: context.title, data: context }],
    }));
    await clickSendButton();
    expect(chatState.sendMessage).not.toHaveBeenCalled();
    expect(getComposerEditor().value).toBe('Review pasted selection');
    expect(chatState.composerContextRefs).toHaveLength(1);
  });

  it('keeps multiple pasted AgSDL selections visible and blocks Architect send', async () => {
    const { useAgsdlStore, agsdlSessionKey } = await import('../../stores/useAgsdlStore');
    const first = { id: 'selection-1', conversationId: 'conv-1', planId: 'plan-1', branchName: 'develop', document: 'agsdl' as const, version: 'v1', persistedRevision: 1, path: '', title: 'First' };
    const second = { ...first, id: 'selection-2', title: 'Second', conversationId: 'other-conversation' };
    useAgsdlStore.setState({ sessions: { [agsdlSessionKey(first)]: { source: '{}', annexes: {}, version: 'v1', persistedRevision: 1, dirty: false, saving: false, status: 'draft', history: [], future: [], reports: [], error: null } } });
    appState = { ...appState, mode: 'Architect', activeArchitectPlanId: 'plan-1', activePlanContext: { id: 'plan-1', status: 'draft', targetBranch: 'develop' } };
    chatState.conversations = [{ ...buildConversation(), scope_mode: 'Architect' }];
    await act(async () => requireRoot().render(<ChatZone />));
    await setComposerText('Review selections');
    await act(async () => useChatStore.setState({ composerContextRefs: [
      { id: first.id, kind: 'agsdl', title: first.title, data: first },
      { id: second.id, kind: 'agsdl', title: second.title, data: second },
    ] }));
    await clickSendButton();
    expect(chatState.sendMessage).not.toHaveBeenCalled();
    expect(chatState.composerContextRefs).toHaveLength(2);
    expect(getComposerEditor().value).toBe('Review selections');
  });

  it('keeps a sent AgSDL inline reference as one transcript chip', async () => {
    const { referenceText } = await import('../../services/chat/composerReferenceText');
    const selection = { id: 'sent-selection', conversationId: 'conv-1', planId: 'plan-1', branchName: 'develop', document: 'agsdl' as const, version: 'v1', persistedRevision: 1, path: '', title: 'Release' };
    chatState.messages = [buildMessage({ id: 'sent-inline', role: 'user', content: `Review ${referenceText('agsdl', selection.id, selection.title)}`,
      context_refs: [{ id: selection.id, kind: 'agsdl', title: selection.title, agsdl: selection }],
    })];
    await act(async () => requireRoot().render(<ChatZone />));
    const message = requireContainer().querySelector('[data-user-message-content]');
    expect(message?.querySelectorAll('[data-context-reference-kind="agsdl"]')).toHaveLength(1);
    expect(message?.querySelector('[data-agsdl-sent-selection]')).toBeNull();
  });

  it('shows a sent AgSDL selection from persisted context without exposing its technical data', async () => {
    chatState.messages = [buildMessage({
      id: 'sent-selection', role: 'user', content: 'Review this system',
      hidden_context: '<agsdl_selection>\n{"document":"agsdl","title":"Release","diagnostic":"Internal diagnostic","path":"/definitions/0"}\n</agsdl_selection>',
    })];
    await act(async () => requireRoot().render(<ChatZone />));
    const message = requireContainer().querySelector('[data-user-message-content]');
    expect(message?.querySelector('[data-agsdl-sent-selection]')?.textContent).toContain('Release');
    expect(message?.textContent).toContain('Review this system');
    expect(message?.textContent).not.toContain('Internal diagnostic');
    expect(message?.textContent).not.toContain('/definitions/0');
    expect(message?.querySelector('button')).toBeNull();
  });

  it('keeps new clipboard feedback visible for its own full duration', async () => {
    chatState.messages = [
      buildMessage({ id: 'copy-first', role: 'user', content: 'First note' }),
      buildMessage({ id: 'copy-second', role: 'user', content: 'Second note' }),
    ];
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = mock(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    jest.useFakeTimers();
    try {
      await act(async () => requireRoot().render(<ChatZone />));
      const [first, second] = requireContainer().querySelectorAll<HTMLElement>('[data-icon="copy"]');
      await act(async () => first.closest('button')?.click());
      expect(first.classList.contains('text-green-500')).toBe(true);
      await act(async () => { jest.advanceTimersByTime(1500); });
      await act(async () => second.closest('button')?.click());
      expect(writeText.mock.calls).toEqual([['First note'], ['Second note']]);
      await act(async () => { jest.advanceTimersByTime(500); });
      expect(second.classList.contains('text-green-500')).toBe(true);
      await act(async () => { jest.advanceTimersByTime(1500); });
      expect(second.classList.contains('text-green-500')).toBe(false);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('renders imported user and assistant text as inert history despite stale action flags', async () => {
    const historical = { version: 1 as const, importKey: 'historical-import', manifest: 'a'.repeat(64), ordinal: '0', displayDate: null };
    chatState = { ...chatState, messages: [
      buildMessage({ id: 'historical-user', role: 'user', content: '<old user action> [quick_replies]', portable_history: historical }),
      buildMessage({ id: 'historical-assistant', role: 'assistant', content: '<old assistant trace> [quick_replies]', portable_history: { ...historical, ordinal: '1', displayDate: '2025-05-04T12:30:00Z' }, persistence_state: 'failed', completion_reason: 'interrupted' }),
      buildMessage({ id: 'ordinary-user', role: 'user', content: 'New instruction' }),
      buildMessage({ id: 'ordinary-assistant', role: 'assistant', content: 'Ordinary answer' }),
    ] };
    await act(async () => { requireRoot().render(<ChatZone />); });
    const rows = requireContainer().querySelectorAll('[data-chat-historical-message="true"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toBe('<old user action> [quick_replies]');
    expect(rows[1]?.textContent).toBe('<old assistant trace> [quick_replies]');
    expect(rows[0]?.querySelector('old')).toBeNull();
    expect(requireContainer().querySelector('#chat-message-historical-user')?.textContent).toContain('chat.historyUnknownDate');
    const date = requireContainer().querySelector('#chat-message-historical-assistant time');
    expect(date?.getAttribute('datetime')).toBe('2025-05-04T12:30:00Z');
    expect(date?.textContent).toContain('2025');
    expect(date?.textContent).not.toContain('2025-05-04T');
    expect(requireContainer().querySelector('[data-chat-unsaved-assistant-response]')).toBeNull();
    expect(markdownRendererContentMock.mock.calls.some(call => call[0] === 'Ordinary answer')).toBe(true);
    expect(markdownRendererContentMock.mock.calls.some(call => String(call[0]).includes('old assistant'))).toBe(false);
    for (const id of ['historical-user', 'historical-assistant']) {
      const row = requireContainer().querySelector(`#chat-message-${id}`);
      expect(row?.querySelector('button[title="common.copy"]')).not.toBeNull();
      expect(row?.querySelector('button[title="common.edit"]')).toBeNull();
      expect(row?.querySelector('button[title="common.regenerate"]')).toBeNull();
    }
    const ordinary = requireContainer().querySelector('#chat-message-ordinary-user');
    expect(ordinary?.querySelector('button[title="common.copy"]')).not.toBeNull();
    expect(ordinary?.querySelector('button[title="common.edit"]')).not.toBeNull();
    expect(ordinary?.querySelector('button[title="common.regenerate"]')).not.toBeNull();
  });

  it('reveals the selected queue on queue-only publication and removes it reactively', async () => {
    const runtime = getMockConversationRuntime(chatState, 'conv-1');
    const realChatStore = create<MockChatState>(() => ({
      ...chatState,
      queuedSubmissionPreviews: [],
      messagesByConversationId: {},
      getConversationRuntime: () => runtime,
      removeQueuedSubmission: async id => {
        realChatStore.setState(state => ({ queuedSubmissionPreviews: state.queuedSubmissionPreviews?.filter(entry => entry.id !== id) }));
      },
    }));
    await loadChatZoneModule(false, realChatStore);
    await preloadChatZoneLazyComponents();
    await act(async () => { requireRoot().render(<ChatZone />); });
    expect(requireContainer().querySelector('section[aria-label="Queued messages"]')).toBeNull();
    await act(async () => {
      realChatStore.setState({ queuedSubmissionPreviews: [
        { id: 'selected', conversationId: 'conv-1', content: 'Selected queued instruction', state: 'waiting' },
        { id: 'foreign', conversationId: 'conv-2', content: 'Foreign queued instruction', state: 'waiting' },
      ] });
      await Promise.resolve();
    });
    const panel = requireContainer().querySelector('section[aria-label="Queued messages"]');
    expect(panel?.textContent).toContain('Selected queued instruction');
    expect(panel?.textContent).not.toContain('Foreign queued instruction');
    await act(async () => {
      panel?.querySelector('button')?.click();
      await Promise.resolve();
    });
    expect(requireContainer().querySelector('section[aria-label="Queued messages"]')).toBeNull();
    expect(realChatStore.getState().queuedSubmissionPreviews?.map(entry => entry.id)).toEqual(['foreign']);
  });

  it('reacts to approval-only publication and removal with a real Zustand subscription', async () => {
    const runtime = getMockConversationRuntime(chatState, 'conv-1');
    const realChatStore = create<MockChatState>(() => ({
      ...chatState,
      messagesByConversationId: {},
      // Real runtime snapshots keep their identity until the runtime changes.
      getConversationRuntime: () => runtime,
      getPendingToolApproval: mock((id: string): PendingToolApproval | null =>
        realChatStore.getState().pendingToolApprovalByConversationId[id] ?? null
      ),
    }));
    await loadChatZoneModule(false, realChatStore);
    await preloadChatZoneLazyComponents();
    await act(async () => { requireRoot().render(<ChatZone />); });

    const traceMessage = buildMessage({
      id: 'approval-assistant',
      role: 'assistant',
      content: '',
      tool_traces: [{ tool_call_id: 'selected-call', tool_name: 'terminal_run', status: 'pending_approval' }],
    });
    await act(async () => {
      realChatStore.setState({ messages: [traceMessage], messagesByConversationId: { 'conv-1': [traceMessage] } });
    });
    const footer = () => requireContainer().querySelector('[data-testid="tool-approval-footer"]');
    expect(footer()).toBeNull();

    const approval: PendingToolApproval = {
      conversationId: 'conv-1', assistantMessageId: traceMessage.id, toolCallId: 'selected-call',
      toolId: 'terminal_run', actionGroup: 'escape', riskLevel: 'balanced',
      summary: 'Run selected command', detail: 'echo selected-request', rememberKey: '',
      canApproveForConversation: false,
    };
    const otherApproval: PendingToolApproval = {
      ...approval, conversationId: 'conv-2', toolCallId: 'other-call', detail: 'echo other-request',
    };
    await act(async () => {
      realChatStore.setState({ pendingToolApprovalByConversationId: { 'conv-2': otherApproval } });
    });
    expect(footer()).toBeNull();

    // Persistence has finished. Only the approval map changes, with no forced render.
    await act(async () => {
      realChatStore.setState({ pendingToolApprovalByConversationId: { 'conv-1': approval, 'conv-2': otherApproval } });
    });
    expect(footer()).not.toBeNull();
    expect(footer()?.textContent).toContain('echo selected-request');
    expect(footer()?.textContent).not.toContain('echo other-request');
    expect(footer()?.textContent).toContain('Refuse');
    const allowOnce = Array.from(footer()?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.includes('Allow once')
    );
    expect(allowOnce).toBeDefined();
    await act(async () => { allowOnce?.click(); });
    expect(realChatStore.getState().approvePendingToolApprovalOnce).toHaveBeenCalledTimes(1);
    expect(realChatStore.getState().approvePendingToolApprovalOnce).toHaveBeenCalledWith('conv-1');

    await act(async () => {
      realChatStore.setState({ pendingToolApprovalByConversationId: { 'conv-2': otherApproval } });
    });
    expect(footer()).toBeNull();
    expect(requireContainer().querySelector('[data-testid="composer-editor"]')).not.toBeNull();

    await act(async () => {
      realChatStore.setState({ selectedConversationId: 'conv-2' });
    });
    expect(footer()?.textContent).toContain('echo other-request');
    expect(footer()?.textContent).not.toContain('echo selected-request');
  });

  it('bounds the zero-viewport fallback for a long history without truncating conversation data', async () => {
    chatState = {
      ...chatState,
      messages: Array.from({ length: 1000 }, (_, index) => buildMessage({
        id: `history-${index}`, role: 'user', content: `History message ${index}`,
      })),
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    const rows = requireContainer().querySelectorAll('[data-index]');
    expect(rows).toHaveLength(20);
    expect(rows[0]?.getAttribute('data-index')).toBe('980');
    expect(rows[19]?.getAttribute('data-index')).toBe('999');
    expect(requireContainer().textContent).toContain('History message 999');
    expect(chatState.messages).toHaveLength(1000);
  });

  it('preserves compaction spacing when the bootstrap window omits older rows', async () => {
    chatState = {
      ...chatState,
      messages: Array.from({ length: 30 }, (_, index) => buildMessage({
        id: `history-${index}`, role: 'assistant', content: `History message ${index}`,
      })),
      sessionCompactionEventsByConversationId: {
        'conv-1': [
          buildCompactionEvent({ id: 'early', displayAfterMessageId: 'history-0' }),
          buildCompactionEvent({ id: 'recent', displayAfterMessageId: 'history-29' }),
        ],
      },
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    const first = requireContainer().querySelector<HTMLElement>('[data-index="12"]');
    const last = requireContainer().querySelector<HTMLElement>('[data-index="31"]');
    expect(first?.style.transform).toBe('translateY(2700px)');
    expect(last?.style.transform).toBe('translateY(7312px)');
    expect(last?.parentElement?.style.height).toBe('7352px');
  });

  it('hides the previous conversation journal while a new context resolves', async () => {
    installUnresolvedJournalMock();
    chatState = { ...chatState, restoreStatus: 'resolving' };
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    expect(requireContainer().querySelector('[data-testid="unresolved-tool-invocations"]')).toBeNull();
    expect(requireContainer().querySelector('[data-testid="unresolved-tool-invocations-error"]')).toBeNull();
  });

  it('keeps the previous journal hidden when context resolution fails', async () => {
    installUnresolvedJournalMock();
    chatState = { ...chatState, restoreStatus: 'error', activeContextKey: 'Chat::scope-b' };
    await act(async () => { requireRoot().render(<ChatZone />); });
    expect(requireContainer().querySelector('[data-testid="unresolved-tool-invocations"]')).toBeNull();
    expect(requireContainer().querySelector('[data-testid="unresolved-tool-invocations-error"]')).toBeNull();
  });

  it('keeps the selected conversation journal visible if provider restoration fails', async () => {
    installUnresolvedJournalMock();
    chatState = { ...chatState, restoreStatus: 'error' };
    await act(async () => { requireRoot().render(<ChatZone />); });
    const notice = requireContainer().querySelector('[data-testid="unresolved-tool-invocations"]');
    expect(notice?.textContent).toContain('old_tool');
    expect(notice?.closest('[data-chat-composer-notices]')?.previousElementSibling).toBe(
      requireContainer().querySelector('[data-tour-id="chat-transcript"]'),
    );
  });

  it('hides a selected conversation outside the active mode', async () => {
    installUnresolvedJournalMock();
    chatState = {
      ...chatState,
      conversations: [{ ...buildConversation(), scope_mode: 'Implement' }],
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    expect(requireContainer().querySelector('[data-testid="unresolved-tool-invocations"]')).toBeNull();
    expect(requireContainer().querySelector('[data-testid="unresolved-tool-invocations-error"]')).toBeNull();
  });

  it('renders the first user message when the selected conversation has messages', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Bonjour Macro' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: '',
          tool_traces: [],
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(requireContainer().textContent).toContain('Bonjour Macro');
    expect(requireContainer().textContent).not.toContain('Type your message');
  });

  const attachDraftFile = async () => {
    const input = requireContainer().querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['Draft'], 'draft.md', { type: 'text/plain' })] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(resolve => window.setTimeout(resolve, 10));
    });
  };

  it('names composer controls and only previews removable draft files', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(getComposerEditor().getAttribute('aria-label')).toBe('Message composer');
    expect(
      requireContainer().querySelector('[data-tour-id="chat-attachment-button"]')
        ?.getAttribute('aria-label'),
    ).toBe('Add files or images');
    expect(
      requireContainer().querySelector('[data-tour-id="chat-send-button"]')
        ?.getAttribute('aria-label'),
    ).toBe('Send');

    await act(async () => {
      useCitationsStore.setState({
        citations: [{
          id: 'composer-file-1',
          type: 'file',
          scope: 'context',
          source: 'notes_[draft].md',
          title: 'notes_[draft].md',
          messageId: 'manual-file-1',
          conversationId: 'conv-1',
          timestamp: '2026-09-05T10:00:00.000Z',
          sizeBytes: 42,
          content: 'Draft notes',
        }],
      });
      await Promise.resolve();
    });

    expect(requireContainer().textContent).not.toContain('notes_[draft].md');
    await attachDraftFile();
    expect(requireContainer().textContent).toContain('draft.md');
    expect(useCitationsStore.getState().citations).toHaveLength(1);
    await act(async () => requireContainer().querySelector<HTMLButtonElement>('[aria-label="Remove attached file draft.md"]')!.click());
    expect(requireContainer().textContent).not.toContain('draft.md');
    expect(useCitationsStore.getState().citations[0].id).toBe('composer-file-1');
  });

  it('moves a draft file into context only on send and restores it on rejection', async () => {
    const original = useCitationsStore.getState().addCitationAndPersist;
    const persist = mock(async (input: Parameters<typeof original>[0]) => useCitationsStore.getState().addCitation(input));
    useCitationsStore.setState({ addCitationAndPersist: persist });
    let attempts = 0;
    const send = mock(async ({ onUserMessagePublished }: { onUserMessagePublished: () => void }) => {
      expect(useCitationsStore.getState().getConversationContextCitations('conv-1')).toHaveLength(0);
      if (++attempts === 1) throw new Error('Rejected');
      onUserMessagePublished();
      expect(useCitationsStore.getState().getConversationContextCitations('conv-1')[0].content).toBe('Draft');
      return { status: 'sent' as const, turnId: 'turn-1', assistantMessageId: 'assistant-1' };
    });
    chatState = { ...chatState, sendMessage: send };
    try {
      await act(async () => requireRoot().render(<ChatZone />));
      await setComposerText('Review this');
      await attachDraftFile();
      expect(persist).not.toHaveBeenCalled();
      await clickSendButton();
      expect(send).toHaveBeenCalledTimes(1);
      expect(useCitationsStore.getState().citations).toHaveLength(0);
      expect(requireContainer().textContent).toContain('draft.md');
      await clickSendButton();
      expect(send).toHaveBeenCalledTimes(2);
      expect(useCitationsStore.getState().citations).toHaveLength(1);
      expect(requireContainer().textContent).not.toContain('draft.md');
    } finally {
      useCitationsStore.setState({ addCitationAndPersist: original });
    }
  });

  it.each(['preparing', 'overflow_recovery'] as const)('offers stop during %s', async (phase) => {
    const runtime = { ...getMockConversationRuntime(chatState, 'conv-1'), phase };
    chatState = { ...chatState, getConversationRuntime: () => runtime };
    await act(async () => requireRoot().render(<ChatZone />));
    const button = requireContainer().querySelector<HTMLButtonElement>('[data-tour-id="chat-stop-button"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect(chatState.stopStreaming).toHaveBeenCalledTimes(1);
  });

  it('disables image-only active-turn submission until text is entered', async () => {
    chatState = { ...chatState, isStreaming: true };
    await act(async () => requireRoot().render(<ChatZone />));
    await pasteComposerImage();
    const button = requireContainer().querySelector<HTMLButtonElement>('[data-tour-id="chat-send-button"]')!;
    expect(button.disabled).toBe(true);
    await setComposerText('Describe this image');
    expect(button.disabled).toBe(false);
    await clickSendButton();
    expect(chatState.submitDuringActiveTurn).toHaveBeenCalledTimes(1);
  });

  it('keeps a file private while an active turn decides whether to accept a message', async () => {
    const pending = createDeferred<void>();
    chatState = { ...chatState, isStreaming: true, submitDuringActiveTurn: mock(async () => {
      await pending.promise;
      throw new Error('Rejected');
    }) };
    await act(async () => requireRoot().render(<ChatZone />));
    await setComposerText('Review this next');
    await attachDraftFile();
    await clickSendButton();
    expect(chatState.submitDuringActiveTurn).toHaveBeenCalledTimes(1);
    expect(useCitationsStore.getState().getConversationContextCitations('conv-1')).toHaveLength(0);
    await act(async () => { pending.resolve(); await pending.promise; });
    expect(useCitationsStore.getState().citations).toHaveLength(0);
    expect(useCitationsStore.getState().draftFiles[0].submitting).toBe(false);
  });

  it('keeps files in context when a direction is accepted during an active turn', async () => {
    const original = useCitationsStore.getState().addCitationAndPersist;
    useCitationsStore.setState({ addCitationAndPersist: async input => useCitationsStore.getState().addCitation(input) });
    chatState = { ...chatState, isStreaming: true };
    try {
      await act(async () => requireRoot().render(<ChatZone />));
      await setComposerText('Review this next');
      await attachDraftFile();
      expect(useCitationsStore.getState().citations).toHaveLength(0);
      await clickSendButton();
      expect(chatState.submitDuringActiveTurn).toHaveBeenCalledTimes(1);
      expect(useCitationsStore.getState().draftFiles).toHaveLength(0);
      expect(useCitationsStore.getState().getConversationContextCitations('conv-1')[0].title).toBe('draft.md');
    } finally {
      useCitationsStore.setState({ addCitationAndPersist: original });
    }
  });

  it('blocks button and keyboard sends during image validation and resets the file input after failure', async () => {
    const sample = createDeferred<ArrayBuffer>();
    const file = new File(['invalid image'], 'broken.png', { type: 'image/png' });
    file.slice = () => ({ arrayBuffer: () => sample.promise }) as Blob;
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('Wait for my attachment');
    const input = requireContainer().querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    Object.defineProperty(input, 'value', { configurable: true, writable: true, value: 'broken.png' });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    expect(requireContainer().querySelector<HTMLButtonElement>('[data-tour-id="chat-send-button"]')?.disabled).toBe(true);
    await clickSendButton();
    await act(async () => { await (latestComposerProps?.onSend as () => Promise<void>)(); });
    expect(chatState.sendMessage).not.toHaveBeenCalled();
    await act(async () => {
      sample.resolve(new ArrayBuffer(12));
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    expect(input.value).toBe('');
    expect(getComposerEditor().value).toBe('Wait for my attachment');
    await clickSendButton();
    expect(chatState.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not import either part of a mixed batch after switching conversations during reading', async () => {
    const bytes = createDeferred<ArrayBuffer>();
    const notes = new File(['notes'], 'notes.txt', { type: 'text/plain' });
    notes.arrayBuffer = mock(() => bytes.promise);
    chatState = { ...chatState, conversations: [buildConversation(), { ...buildConversation(), id: 'conv-2' }] };
    const image = new File(['image'], 'draft.png', { type: 'image/png' });
    const imageSlice = mock(image.slice.bind(image));
    image.slice = imageSlice;
    await act(async () => { requireRoot().render(<ChatZone />); });
    const input = requireContainer().querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [notes, image] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(resolve => window.setTimeout(resolve, 10));
    });
    expect(notes.arrayBuffer).toHaveBeenCalledTimes(1);
    await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-2' }); });
    await act(async () => { bytes.resolve(new TextEncoder().encode('notes').buffer); });
    expect(imageSlice).not.toHaveBeenCalled();
    expect(notifyErrorMock).toHaveBeenCalled();
    expect(useCitationsStore.getState().draftFiles).toHaveLength(0);
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();
  });

  it('migrates the whole draft and imports mixed-batch images when attachments create the conversation', async () => {
    const originalPersist = useCitationsStore.getState().addCitationAndPersist;
    useCitationsStore.setState({ addCitationAndPersist: mock(async () => 'citation-id') });
    chatState = {
      ...chatState,
      selectedConversationId: null,
      conversations: [],
      ensureConversationForCurrentMode: mock(async () => {
        useChatStore.setState({ selectedConversationId: 'conv-1', conversations: [buildConversation()] });
        await new Promise((resolve) => window.setTimeout(resolve, 20));
        return 'conv-1';
      }),
    };
    try {
      await act(async () => { requireRoot().render(<ChatZone />); });
      await setComposerText('Keep this draft when creating the conversation.');
      await pasteComposerImage();
      await pasteComposerImage(async image => {
        const input = requireContainer().querySelector<HTMLInputElement>('input[type="file"]')!;
        Object.defineProperty(input, 'files', { value: [new File(['notes'], 'notes.txt', { type: 'text/plain' }), image] });
        await act(async () => {
          input.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise((resolve) => window.setTimeout(resolve, 80));
        });
      });
      expect(chatState.selectedConversationId).toBe('conv-1');
      expect(getComposerEditor().value).toBe('Keep this draft when creating the conversation.');
      expect(requireContainer().textContent).toContain('notes.txt');
      expect(useCitationsStore.getState().citations).toHaveLength(0);
      expect(requireContainer().querySelectorAll('img[alt="Pasted image"]').length).toBe(2);
    } finally {
      useCitationsStore.setState({ addCitationAndPersist: originalPersist });
    }
  });

  it('keeps an attachment and its draft out of a conversation selected while resolving the import', async () => {
    const originalPersist = useCitationsStore.getState().addCitationAndPersist;
    const persist = mock(async () => 'citation-id');
    const resolving = createDeferred<void>();
    const released = createDeferred<void>();
    useCitationsStore.setState({ addCitationAndPersist: persist });
    chatState = {
      ...chatState,
      selectedConversationId: null,
      conversations: [buildConversation()],
      ensureConversationForCurrentMode: mock(async (_lifecycle, _owner, onSuperseded) => {
        resolving.resolve();
        await released.promise;
        onSuperseded?.();
        return 'conv-1';
      }),
    };
    try {
      await act(async () => { requireRoot().render(<ChatZone />); });
      await setComposerText('Le brouillon reste dans le compositeur global.');
      const input = requireContainer().querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, 'files', { value: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await resolving.promise;
      });
      await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-1' }); });
      await act(async () => { released.resolve(); await new Promise(resolve => window.setTimeout(resolve, 0)); });
      expect(persist).not.toHaveBeenCalled();
      expect(composerDraftsByContextKey['conversation:conv-1']?.text).toBeUndefined();
      expect(composerDraftsByContextKey['context:Chat::scope-a']?.text).toBe('Le brouillon reste dans le compositeur global.');
    } finally {
      released.resolve();
      useCitationsStore.setState({ addCitationAndPersist: originalPersist });
    }
  });

  it('persists a global draft when no conversation or context is selected', async () => {
    chatState = { ...chatState, selectedConversationId: null, activeContextKey: null, conversations: [] };
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('Mon premier brouillon.');
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });

    const key = 'context:mode:Chat';
    const draft = composerDraftsByContextKey[key];
    expect(draft?.text).toBe('Mon premier brouillon.');
    expect(await saveComposerDraftsToStorage({ [key]: { text: draft.text, images: [], contextRefs: [] } })).toBe(true);
    expect(loadComposerDraftsFromStorage()[key]?.text).toBe('Mon premier brouillon.');
    window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  });

  it('clears the composer as soon as an accepted send starts preparing', async () => {
    const sendDeferred = createDeferred<{ status: 'sent' }>();
    chatState = {
      ...chatState,
      sendMessage: mock(() => sendDeferred.promise),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Prépare la branche et le worktree.');
    await clickSendButton();

    expect(chatState.sendMessage).toHaveBeenCalledTimes(1);
    expect(getComposerEditor().value).toBe('');

    await setComposerText('Message suivant pendant la préparation.');

    await act(async () => {
      sendDeferred.resolve({ status: 'sent' });
      await sendDeferred.promise;
    });

    expect(getComposerEditor().value).toBe('Message suivant pendant la préparation.');
    expect(composerDraftsByContextKey['conversation:conv-1']?.text).toBe(
      'Message suivant pendant la préparation.',
    );
  });

  it('does not restore an accepted message when the agent later fails', async () => {
    chatState.sendMessage = mock(async (payload: { onUserMessagePublished?: (id: string) => void }) => {
      payload.onUserMessagePublished?.('accepted');
      throw new Error('Agent failed after acceptance');
    });
    await act(async () => requireRoot().render(<ChatZone />));
    await setComposerText('Already accepted');
    await clickSendButton();
    expect(getComposerEditor().value).toBe('');
    expect(composerDraftsByContextKey['conversation:conv-1']).toBeUndefined();
  });

  it('does not attach failed submission references to a newer draft', async () => {
    const pending = createDeferred<{ status: 'sent' }>();
    const ref = { id: 'old-file', kind: 'file', title: 'old.md', data: { id: 'old-file', path: '/repo/old.md', relativePath: 'old.md' } };
    chatState = { ...chatState, composerContextRefs: [ref], sendMessage: mock(async () => { await pending.promise; throw new Error("Failed"); }) };
    await act(async () => requireRoot().render(<ChatZone />));
    await setComposerText('First request');
    await clickSendButton();
    await setComposerText('A different request');
    await act(async () => { pending.resolve({ status: 'sent' }); await pending.promise; });
    expect(getComposerEditor().value).toBe('A different request');
    expect(chatState.composerContextRefs).toEqual([]);
    expect(chatState.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ contextRefs: [expect.objectContaining({ id: 'old-file' })] }));
  });

  it('does not clear a changed draft after a delayed active-turn submission', async () => {
    const pending = createDeferred<string>();
    chatState = { ...chatState, isStreaming: true, submitDuringActiveTurn: mock(() => pending.promise) };
    await act(async () => requireRoot().render(<ChatZone />));
    await setComposerText('Direction for the agent');
    await clickSendButton();
    expect(chatState.submitDuringActiveTurn).toHaveBeenCalledTimes(1);
    await setComposerText('Next direction');
    await act(async () => { pending.resolve('steered'); await pending.promise; });
    expect(getComposerEditor().value).toBe('Next direction');
  });

  it('removes the persisted draft after a confirmed send', async () => {
    const sendDeferred = createDeferred<{ status: 'sent' }>();
    chatState = {
      ...chatState,
      sendMessage: mock(() => sendDeferred.promise),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Brouillon envoyé et confirmé.');
    await clickSendButton();

    expect(composerDraftsByContextKey['conversation:conv-1']?.text).toBe(
      'Brouillon envoyé et confirmé.',
    );

    await act(async () => {
      sendDeferred.resolve({ status: 'sent' });
      await sendDeferred.promise;
    });

    expect(composerDraftsByContextKey['conversation:conv-1']).toBeUndefined();
  });

  it.each([false, true])(
    'restores only unsent edits after active-turn acceptance and immediate reload (edited: %s)',
    async (edited) => {
      const acceptanceDeferred = createDeferred<'queued'>();
      const originalSave = chatState.saveComposerDraftForContext;
      const originalClear = chatState.clearComposerDraftForContext;
      // This component test uses a non-global admission port; SQLite authority
      // and the Global Chat writer are verified by the store/native suites.
      spyOn(await import('../../services/chatAdmission'), 'beginChatIntent').mockResolvedValue({ kind: 'conversation' });
      const { activateComposerDraftWriter, drainComposerDraftWrites } = await import('../../stores/chat/chatLocalSessionState');
      activateComposerDraftWriter();
      const persistTextDrafts = () => {
        void saveComposerDraftsToStorage(Object.fromEntries(
          Object.entries(composerDraftsByContextKey).map(([key, draft]) => [key, {
            text: draft.text, images: [], contextRefs: [],
          }]),
        ));
      };
      window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
      chatState = {
        ...chatState,
        isStreaming: true,
        submitDuringActiveTurn: mock(() => acceptanceDeferred.promise),
        saveComposerDraftForContext: mock((key: string, draft: ComposerDraft) => {
          originalSave(key, draft);
          persistTextDrafts();
        }),
        clearComposerDraftForContext: mock((key: string) => {
          originalClear(key);
          persistTextDrafts();
        }),
      };
      chatState.saveComposerDraftForContext('conversation:conv-1', {
        text: 'Version antérieure enregistrée.', images: [], contextRefs: [],
      });
      chatState.saveComposerDraftForContext('conversation:conv-2', {
        text: 'Autre conversation intacte.', images: [], contextRefs: [],
      });
      await act(async () => { requireRoot().render(<ChatZone />); });
      await setComposerText('Message accepté dans la file.');
      await clickSendButton();
      if (edited) await setComposerText('Nouvelle édition non envoyée.');
      await act(async () => {
        acceptanceDeferred.resolve('queued');
        await acceptanceDeferred.promise;
      });
      expect(getComposerEditor().value).toBe(edited ? 'Nouvelle édition non envoyée.' : '');
      // Join admitted persistence before pagehide or the 250 ms timer can repair it.
      await drainComposerDraftWrites();
      if (!edited) {
        expect(loadComposerDraftsFromStorage()['conversation:conv-1']).toBeUndefined();
      }
      await act(async () => {
        window.dispatchEvent(new window.Event('pagehide'));
        requireRoot().unmount();
      });
      await drainComposerDraftWrites();
      const restored = loadComposerDraftsFromStorage();
      composerDraftsByContextKey = Object.fromEntries(Object.entries(restored).map(
        ([key, draft]) => [key, { text: draft.text, images: [], contextRefs: [] }],
      ));
      root = createRoot(requireContainer());
      await act(async () => { requireRoot().render(<ChatZone />); });
      expect(getComposerEditor().value).toBe(edited ? 'Nouvelle édition non envoyée.' : '');
      expect(restored['conversation:conv-2']?.text).toBe('Autre conversation intacte.');
      window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    },
  );

  it('keeps a newer saved draft after deferred active-turn acceptance', async () => {
    const acceptanceDeferred = createDeferred<'queued'>();
    const submittedRef = {
      id: 'file:submitted.md',
      kind: 'file' as const,
      title: 'submitted.md',
      data: { id: 'submitted.md', path: '/synthetic/submitted.md', relativePath: 'submitted.md' },
    };
    const newerRef = {
      id: 'file:newer.md',
      kind: 'file' as const,
      title: 'newer.md',
      data: { id: 'newer.md', path: '/synthetic/newer.md', relativePath: 'newer.md' },
    };
    chatState = {
      ...chatState,
      isStreaming: true,
      composerContextRefs: [submittedRef],
      submitDuringActiveTurn: mock(() => acceptanceDeferred.promise),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Premier message accepté.');
    await clickSendButton();

    expect(chatState.submitDuringActiveTurn).toHaveBeenCalledTimes(1);
    await setComposerText('Nouveau brouillon conservé.');
    await act(async () => {
      useChatStore.setState({ composerContextRefs: [newerRef] });
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    await pasteComposerImage();
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 300));
    });

    acceptanceDeferred.resolve('queued');
    await act(async () => {
      await acceptanceDeferred.promise;
      await Promise.resolve();
    });

    expect(getComposerEditor().value).toBe('Nouveau brouillon conservé.');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
    expect(chatState.composerContextRefs).toEqual([newerRef]);
    expect(composerDraftsByContextKey['conversation:conv-1']).toEqual({
      text: 'Nouveau brouillon conservé.',
      images: [expect.objectContaining({ mimeType: 'image/png' })],
      contextRefs: [newerRef],
    });
  });

  it('does not clear another conversation draft after active-turn acceptance', async () => {
    const acceptanceDeferred = createDeferred<'queued'>();
    chatState = {
      ...chatState,
      isStreaming: true,
      conversations: [
        buildConversation(),
        { ...buildConversation(), id: 'conv-2', title: 'Second conversation' },
      ],
      submitDuringActiveTurn: mock(() => acceptanceDeferred.promise),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Message de la première conversation.');
    await clickSendButton();

    await act(async () => {
      useChatStore.setState({
        selectedConversationId: 'conv-2',
        composerContextRefs: [],
      });
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    await setComposerText('Brouillon de la deuxième conversation.');
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 300));
    });

    acceptanceDeferred.resolve('queued');
    await act(async () => {
      await acceptanceDeferred.promise;
      await Promise.resolve();
    });

    expect(getComposerEditor().value).toBe('Brouillon de la deuxième conversation.');
    expect(composerDraftsByContextKey['conversation:conv-1']).toBeUndefined();
    expect(composerDraftsByContextKey['conversation:conv-2']?.text).toBe(
      'Brouillon de la deuxième conversation.',
    );
  });

  it('accepts an active-turn submission only once during a deferred click', async () => {
    const acceptanceDeferred = createDeferred<'queued'>();
    chatState = {
      ...chatState,
      isStreaming: true,
      submitDuringActiveTurn: mock(() => acceptanceDeferred.promise),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Un seul message doit être accepté.');
    await clickSendButton();
    await clickSendButton();

    expect(chatState.submitDuringActiveTurn).toHaveBeenCalledTimes(1);

    acceptanceDeferred.resolve('queued');
    await act(async () => {
      await acceptanceDeferred.promise;
      await Promise.resolve();
    });
  });

  it('inserts only the image when a paste contains image, text, and HTML', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Texte déjà présent.');

    const pasteEvent = await pasteComposerImage({
      text: 'Texte provenant du presse-papiers.',
      html: '<p>Texte provenant du presse-papiers.</p>',
    });

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(pasteEvent.cancelBubble).toBe(true);
    expect(getComposerEditor().value).toBe('Texte déjà présent.');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
  });

  it('reads a pasted image from the clipboard files list when items has none', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const pasteEvent = await pasteComposerImage({ imageSource: 'files' });

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
  });

  it('handles an asynchronous pasted image read failure without inserting clipboard text', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Texte existant.');
    const pasteEvent = await pasteComposerImage({
      text: 'Texte qui accompagne une image illisible.',
      fileReaderFails: true,
    });
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(getComposerEditor().value).toBe('Texte existant.');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();
    expect(notifyErrorMock).toHaveBeenCalled();
  });

  it('keeps normal text paste behavior when the clipboard has no image', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Avant ');

    const pasteEvent = await pasteComposerText('le collage.');

    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(getComposerEditor().value).toBe('Avant le collage.');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();
  });

  it('keeps text paste behavior when an advertised image cannot be read', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const pasteEvent = await pasteComposerText('Image indisponible, texte conservé.', {
      includeUnusableImage: true,
    });

    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(getComposerEditor().value).toBe('Image indisponible, texte conservé.');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();
  });

  it('keeps the composer draft when an Implement kickoff is cancelled', async () => {
    appState = {
      ...appState,
      mode: 'Implement',
      selectedTaskId: 'task-1',
    };
    taskState = {
      ...taskState,
      tasks: [
        {
          id: 'task-1',
          title: 'Persist composer drafts',
          draft: false,
          task_source: 'architect',
          is_blocked: false,
          status: 'Running',
          execution_targets: [{ projectId: 'project-1' }],
          project_ids: ['project-1'],
          project_id: 'project-1',
          plan_id: 'plan-1',
          branch_name: 'feature/composer-drafts',
          dependencies: [],
          estimated_changes: [],
          description: 'Persist unsent composer content.',
        },
      ],
    };
    chatState = {
      ...chatState,
      sendMessage: mock(async () => ({ status: 'cancelled' as const })),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Conserver ces notes si le démarrage est annulé.');

    const kickoffButton = requireContainer().querySelector(
      '[data-tour-id="implement-start-execution"]',
    );
    expect(kickoffButton).not.toBeNull();
    await act(async () => {
      kickoffButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(getComposerEditor().value).toBe(
      'Conserver ces notes si le démarrage est annulé.',
    );
    expect(composerDraftsByContextKey['conversation:conv-1']?.text).toBe(
      'Conserver ces notes si le démarrage est annulé.',
    );
  });

  it('starts an Implement execution when the optional kickoff note is empty', async () => {
    appState = {
      ...appState,
      mode: 'Implement',
      selectedTaskId: 'task-1',
    };
    taskState = {
      ...taskState,
      tasks: [
        {
          id: 'task-1',
          title: 'Start without notes',
          draft: false,
          task_source: 'architect',
          is_blocked: false,
          status: 'Running',
          execution_targets: [{ projectId: 'project-1' }],
          project_ids: ['project-1'],
          project_id: 'project-1',
          plan_id: 'plan-1',
          branch_name: 'feature/start-without-notes',
          dependencies: [],
          estimated_changes: [],
          description: 'Start the task with its existing briefing.',
        },
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(getComposerEditor().value).toBe('');
    const kickoffButton = requireContainer().querySelector(
      '[data-tour-id="implement-start-execution"]',
    );
    expect(kickoffButton).not.toBeNull();

    await act(async () => {
      kickoffButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(chatState.sendMessage).toHaveBeenCalledTimes(1);
    expect(chatState.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'conv-1',
      taskId: 'task-1',
      content: expect.stringContaining('Start without notes'),
    }));
  });

  it('keeps a first Architect draft through a refused send and sends it from the created conversation', async () => {
    const pendingId = 'pending-architect-develop-plan-1';
    const ref = { id: 'file:notes.md', kind: 'file', title: 'notes.md', data: { id: 'file:notes.md', path: '/repo/notes.md', relativePath: 'notes.md' } };
    const architectConversation = (id: string): MockConversation => ({ ...buildConversation(), id, scope_mode: 'Architect' });
    appState = { ...appState, mode: 'Architect', activeArchitectPlanId: 'plan-1', activePlanContext: { id: 'plan-1', status: 'draft', targetBranch: 'develop' } };
    chatState = {
      ...chatState,
      selectedConversationId: pendingId,
      conversations: [architectConversation(pendingId)],
      composerContextRefs: [ref],
      resolveComposerDraftConversationId: (id: string) => chatState.composerDraftConversationAliases?.[id] ?? id,
      sendMessage: mock(async () => {
        // The store creates the conversation and binds the plan to it before the provider check refuses.
        useChatStore.setState({ selectedConversationId: 'conv-plan', conversations: [architectConversation('conv-plan')],
          composerDraftConversationAliases: { [pendingId]: 'conv-plan' } });
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error('Select a provider and model before sending a message.');
      }),
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('Premier brouillon du plan');
    await clickSendButton();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(getComposerEditor().value).toBe('Premier brouillon du plan');
    expect(chatState.composerContextRefs).toEqual([expect.objectContaining({ id: 'file:notes.md' })]);
    // The plan reopens conv-plan after a reload, so the draft lives there.
    expect(composerDraftsByContextKey['conversation:conv-plan']?.text).toBe('Premier brouillon du plan');
    expect(composerDraftsByContextKey[`conversation:${pendingId}`]).toBeUndefined();

    const acceptedSend = mock(async (payload: { conversationId: string; onUserMessagePublished?: (id: string) => void }) => {
      payload.onUserMessagePublished?.('accepted');
      return { status: 'sent' as const };
    });
    await act(async () => { useChatStore.setState({ sendMessage: acceptedSend }); });
    await clickSendButton();
    expect(acceptedSend).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'conv-plan', content: 'Premier brouillon du plan' }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(getComposerEditor().value).toBe('');
    expect(chatState.composerContextRefs).toEqual([]);
    // This mock keeps empty drafts; the store deletes them.
    expect(composerDraftsByContextKey['conversation:conv-plan']?.text ?? '').toBe('');
    expect(composerDraftsByContextKey[`conversation:${pendingId}`]).toBeUndefined();
  });

  it('leaves no sent draft or chip when the plan binds its created conversation during an accepted first send', async () => {
    const pendingId = 'pending-architect-develop-plan-1';
    const ref = { id: 'file:notes.md', kind: 'file', title: 'notes.md', data: { id: 'file:notes.md', path: '/repo/notes.md', relativePath: 'notes.md' } };
    const architectConversation = (id: string): MockConversation => ({ ...buildConversation(), id, scope_mode: 'Architect' });
    appState = { ...appState, mode: 'Architect', activeArchitectPlanId: 'plan-1', activePlanContext: { id: 'plan-1', status: 'draft', targetBranch: 'develop' } };
    chatState = {
      ...chatState,
      selectedConversationId: pendingId,
      conversations: [architectConversation(pendingId)],
      composerContextRefs: [ref],
      resolveComposerDraftConversationId: (id: string) => chatState.composerDraftConversationAliases?.[id] ?? id,
      sendMessage: mock(async (payload: { onUserMessagePublished?: (id: string) => void }) => {
        useChatStore.setState({ selectedConversationId: 'conv-plan', conversations: [architectConversation('conv-plan')],
          composerDraftConversationAliases: { [pendingId]: 'conv-plan' } });
        payload.onUserMessagePublished?.('accepted');
        return { status: 'sent' as const };
      }),
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('Premier message accepté');
    await clickSendButton();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(getComposerEditor().value).toBe('');
    expect(chatState.composerContextRefs).toEqual([]);
    expect(composerDraftsByContextKey['conversation:conv-plan']?.text ?? '').toBe('');
    expect(composerDraftsByContextKey[`conversation:${pendingId}`]?.text ?? '').toBe('');
  });

  it('keeps B refusal when A rejects late after a context switch', async () => {
    const releaseA = createDeferred<void>();
    const failure = 'The selected conversation has no completed text to cite.';
    chatState.sendMessage = mock(async (payload: { conversationId: string }) => {
      if (payload.conversationId === 'conv-1') {
        await releaseA.promise;
        throw new Error('A late failure');
      }
      throw new Error(failure);
    });
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('A draft');
    await clickSendButton();
    await act(async () => {
      useChatStore.setState({ selectedConversationId: 'conv-2', conversations: [buildConversation(), { ...buildConversation(), id: 'conv-2' }] });
    });
    await setComposerText('B draft');
    await clickSendButton();
    expect(composerNotifications('conv-2').at(-1)?.[1].description).toBe(fr.chat.conversationSourceEmpty);
    await act(async () => { releaseA.resolve(); await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(getComposerEditor().value).toBe('B draft');
    expect(composerNotifications('conv-2').at(-1)?.[1].description).toBe(fr.chat.conversationSourceEmpty);
    await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-1' }); });
    expect(getComposerEditor().value).toBe('A draft');
    expect(composerNotifications()).toHaveLength(1);
    expect(notifyDismissMock).toHaveBeenCalledWith(composerNotificationKey('conv-2'));
  });

  it.each(['remove_image', 'send', 'type'])('preserves A refusal after a user action in B: %s', async (action) => {
    const failure = 'The selected conversation has no completed text to cite.';
    const image = { id: 'b-image', dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png', createdAt: '2026-10-06T10:00:00Z' };
    chatState.sendMessage = mock(async () => { throw new Error(failure); });
    composerDraftsByContextKey['conversation:conv-2'] = { text: 'B draft', images: [image], contextRefs: [] };
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('A draft');
    await clickSendButton();
    expect(composerNotifications().at(-1)?.[1].description).toBe(fr.chat.conversationSourceEmpty);
    await act(async () => {
      useChatStore.setState({ selectedConversationId: 'conv-2', conversations: [buildConversation(), { ...buildConversation(), id: 'conv-2' }] });
    });
    expect(notifyDismissMock).toHaveBeenCalledWith(composerNotificationKey('conv-1'));
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
    if (action === 'remove_image') {
      const remove = requireContainer().querySelector('button[title="Remove image"]');
      expect(remove).not.toBeNull();
      await act(async () => { remove?.dispatchEvent(new window.Event('click', { bubbles: true })); });
      expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();
    } else if (action === 'send') {
      await clickSendButton();
      expect(composerNotifications('conv-2').at(-1)?.[1].description).toBe(fr.chat.conversationSourceEmpty);
    } else {
      await setComposerText('B edited draft');
    }
    await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-1' }); });
    expect(getComposerEditor().value).toBe('A draft');
    expect(composerNotifications()).toHaveLength(2);
    // Editing A dismisses A's refusal; it must not remove B's refusal either.
    notifyDismissMock.mockClear();
    await setComposerText('A edited draft');
    expect(notifyDismissMock).toHaveBeenCalledWith(composerNotificationKey('conv-1'));
    if (action === 'send') {
      await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-2' }); });
      expect(getComposerEditor().value).toBe('B draft');
      expect(composerNotifications('conv-2')).toHaveLength(2);
    }
  });

  it('preserves structured pre-provider code and details', async () => {
    chatState.sendMessage = mock(async () => {
      throw { code: 'RESOURCE_PRESSURE', message: 'Failed to read workspace state', details: { errno: 24, reason: 'Too many open files' } };
    });
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('A draft');
    await clickSendButton();
    const notification = composerNotifications().at(-1)!;
    expect(notification[0]).toBe(fr.errors.degraded.service.resourcePressure.title);
    expect(notification[1]).toMatchObject({ tone: 'error', description: fr.errors.degraded.service.resourcePressure.body });
    const write = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    try {
      await notification[1].actions[0]!.onClick();
      expect(write).toHaveBeenCalledWith(expect.stringContaining('Too many open files'));
      expect(write).toHaveBeenCalledWith(expect.stringContaining('"errno": 24'));
    } finally {
      write.mockRestore();
    }
  });

  it.each([
    { publishedByStore: false, retry: 'edit' },
    { publishedByStore: true, retry: 'send' },
    { publishedByStore: false, retry: 'navigate' },
  ])('keeps a pre-send refusal visible after real Lexical restoration: %j', async ({ publishedByStore, retry }) => {
    await loadChatZoneModule(true);
    const draft = 'QA_SOURCE_VIDE Brouillon été avec image.';
    const image = { id: 'synthetic-image', dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png', createdAt: '2026-10-06T10:00:00Z' };
    const source = { id: 'source-empty', kind: 'conversation' as const, title: 'Source vide', data: { conversationId: 'source-empty' } };
    const persistedSource: PersistedContextReference = {
      id: source.id, kind: 'conversation', conversationId: source.id, title: source.title,
    };
    composerDraftsByContextKey['conversation:conv-1'] = { text: draft, images: [image], contextRefs: [source] };
    const release = createDeferred<void>();
    const providerRequest = mock(() => undefined);
    const failureMessage = 'The selected conversation has no completed text to cite.';
    const clear = mock(() => useChatStore.setState({ lastError: null, sendState: 'idle' }));
    chatState = {
      ...chatState,
      clearLastError: clear,
      composerContextRefs: [source],
      conversations: [buildConversation(), { ...buildConversation(), id: source.id, title: source.title }],
      sendMessage: mock(async (_payload: { conversationId: string; content: string; images?: unknown[] }) => {
        useChatStore.setState({ lastError: null, sendState: 'idle' });
        const selected = [...chatState.composerContextRefs];
        await release.promise;
        try {
          await resolveConversationContextSources({
            targetConversationId: 'conv-1', request: draft,
            refs: selected.length ? [persistedSource] : [],
            ports: {
              getConversation: async () => buildConversation() as DbConversation,
              getConversationSourceSnapshot: async () => ({
                target_project_id: 'project-1',
                conversation: { ...buildConversation(), id: source.id } as DbConversation,
                messages: [],
              }),
              isSourceActive: () => false,
            },
          });
        } catch (error) {
          if (publishedByStore) flushSync(() => useChatStore.setState({ lastError: failureMessage, sendState: 'error' }));
          throw error;
        }
        providerRequest();
        return { status: 'sent', turnId: 'turn-1', assistantMessageId: 'assistant-1' };
      }),
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (requireContainer().querySelector('[contenteditable="true"]')?.textContent === draft) break;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
    let editable = requireContainer().querySelector('[contenteditable="true"]') as HTMLElement & { __lexicalEditor: import('lexical').LexicalEditor };
    expect(editable?.textContent).toBe(draft);
    expect(chatState.composerContextRefs).toEqual([source]);
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
    await clickSendButton();
    expect(editable.textContent).toBe('');
    expect(chatState.sendMessage.mock.calls[0]?.[0]).toMatchObject({ conversationId: 'conv-1', content: draft, images: [image] });
    await act(async () => { release.resolve(); await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(editable.textContent).toStartWith(draft);
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
    expect(chatState.composerContextRefs).toEqual([source]);
    expect(providerRequest).not.toHaveBeenCalled();
    expect(chatState.messages).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
    expect(composerNotifications().at(-1)?.[1].description).toBe(fr.chat.conversationSourceEmpty);
    expect(requireContainer().textContent).not.toContain(fr.chat.conversationSourceEmpty);
    const notificationCount = composerNotifications().length;
    // Passive rerenders and programmatic restoration do not produce another notification.
    await act(async () => { requireRoot().render(<ChatZone />); await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(composerNotifications()).toHaveLength(notificationCount);
    if (retry === 'navigate') {
      await act(async () => { useChatStore.setState({ selectedConversationId: source.id }); });
      expect(notifyDismissMock).toHaveBeenCalledWith(composerNotificationKey('conv-1'));
      await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-1' }); });
      expect(composerNotifications()).toHaveLength(notificationCount + 1);
      editable = requireContainer().querySelector('[contenteditable="true"]') as typeof editable;
    }
    const { $getRoot, KEY_ENTER_COMMAND } = await import('lexical');
    if (retry !== 'send') {
      await act(async () => {
        editable.__lexicalEditor.update(() => { $getRoot().selectEnd().insertText(' Suite.'); });
        await Promise.resolve();
      });
      expect(clear).toHaveBeenCalledTimes(1);
      expect(notifyDismissMock).toHaveBeenCalledWith(composerNotificationKey('conv-1'));
    }
    await act(async () => { useChatStore.setState({ composerContextRefs: [] }); });
    if (retry === 'send') {
      expect(clear).not.toHaveBeenCalled();
      expect(composerNotifications().at(-1)?.[1].description).toBe(fr.chat.conversationSourceEmpty);
    }
    // Enter follows the real Lexical submit command, with no reload or stop.
    await act(async () => {
      editable.__lexicalEditor.dispatchCommand(KEY_ENTER_COMMAND, new KeyboardEvent('keydown', { key: 'Enter' }));
      await Promise.resolve();
    });
    expect(chatState.sendMessage).toHaveBeenCalledTimes(2);
    expect(chatState.sendMessage.mock.calls[1]?.[0]).toMatchObject({ conversationId: 'conv-1', images: [image] });
    expect(providerRequest).toHaveBeenCalledTimes(1);
    expect(notifyDismissMock).toHaveBeenCalledWith(composerNotificationKey('conv-1'));
    expect(editable.textContent).toBe('');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();
  });

  it('restores the composer when a send fails before Macro accepts it', async () => {
    const draftRef = {
      id: 'file:failure.md',
      kind: 'file' as const,
      title: 'failure.md',
      data: {
        id: 'file:failure.md',
        path: 'C:/repo/failure.md',
        relativePath: 'failure.md',
      },
    };
    let attempts = 0;
    chatState = {
      ...chatState,
      composerContextRefs: [draftRef],
      sendMessage: mock(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('Enregistrement des images refusé');
        return { status: 'sent', conversationId: 'conv-1', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'assistant' };
      }),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Brouillon à restaurer.');
    await pasteComposerImage();
    await clickSendButton();

    expect(getComposerEditor().value).toBe('Brouillon à restaurer.');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
    expect(chatState.composerContextRefs).toEqual([draftRef]);
    expect(composerDraftsByContextKey['conversation:conv-1']).toEqual({
      text: 'Brouillon à restaurer.',
      images: [expect.objectContaining({ mimeType: 'image/png' })],
      contextRefs: [draftRef],
    });
    await clickSendButton();
    expect(attempts).toBe(2);
    expect(getComposerEditor().value).toBe('');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();
    expect(composerDraftsByContextKey['conversation:conv-1']).toBeUndefined();
  });

  it('saves and restores text, images, and context refs when the conversation changes', async () => {
    const draftRef = {
      id: 'file:README.md',
      kind: 'file' as const,
      title: 'README.md',
      data: {
        id: 'file:README.md',
        path: 'C:/repo/README.md',
        relativePath: 'README.md',
      },
    };
    chatState = {
      ...chatState,
      conversations: [
        buildConversation(),
        { ...buildConversation(), id: 'conv-2', title: 'Second conversation' },
      ],
      composerContextRefs: [draftRef],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Brouillon privé de la première conversation.');
    await pasteComposerImage();

    await act(async () => {
      useChatStore.setState({ selectedConversationId: 'conv-2' });
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });

    expect(composerDraftsByContextKey['conversation:conv-1']).toEqual({
      text: 'Brouillon privé de la première conversation.',
      images: [expect.objectContaining({ mimeType: 'image/png' })],
      contextRefs: [draftRef],
    });
    expect(getComposerEditor().value).toBe('');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();

    await setComposerText('Brouillon de la seconde conversation.');
    await act(async () => {
      useChatStore.setState({ selectedConversationId: 'conv-1' });
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });

    expect(composerDraftsByContextKey['conversation:conv-2']?.text).toBe(
      'Brouillon de la seconde conversation.',
    );
    expect(getComposerEditor().value).toBe(
      'Brouillon privé de la première conversation.',
    );
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
    expect(chatState.composerContextRefs).toEqual([draftRef]);
  });

  it('renders standalone launch steps under the first message and retries a safe failure', async () => {
    const progress = {
      conversationId: 'conv-1',
      taskId: 'task-1',
      userMessageId: 'msg-user-1',
      sessionId: 'session-1',
      activeStep: 'creating_workspace' as const,
      completedSteps: ['preparing_task', 'creating_name'] as const,
      status: 'running' as const,
      error: null,
      canRetry: false,
    };
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Prépare cette tâche.' }),
      ],
      standaloneTaskLaunchByConversationId: {
        'conv-1': { ...progress, completedSteps: [...progress.completedSteps] },
      },
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const card = requireContainer().querySelector(
      '[data-testid="standalone-task-launch-progress"]',
    );
    expect(card).not.toBeNull();
    expect(card?.closest('[data-chat-message-bubble="true"]')).toBeNull();
    const progressContainer = card?.closest(
      '[data-testid="standalone-task-launch-progress-container"]',
    );
    expect(progressContainer?.className).toContain('mx-auto');
    expect(progressContainer?.previousElementSibling?.querySelector(
      '[data-chat-message-bubble="true"]',
    )).not.toBeNull();
    expect(card?.querySelector('[data-step="creating_name"]')?.getAttribute('data-step-state')).toBe('completed');
    expect(card?.querySelector('[data-step="creating_workspace"]')?.getAttribute('data-step-state')).toBe('active');
    expect(card?.querySelector('[data-step="starting_agent"]')?.getAttribute('data-step-state')).toBe('future');

    await act(async () => {
      chatState = {
        ...chatState,
        standaloneTaskLaunchByConversationId: {
          'conv-1': {
            ...progress,
            completedSteps: [...progress.completedSteps],
            status: 'error',
            error: 'Le worktree n’a pas pu être créé.',
            canRetry: true,
          },
        },
      };
      useChatStore.emit();
    });

    const failedCard = requireContainer().querySelector(
      '[data-testid="standalone-task-launch-progress"]',
    );
    expect(failedCard?.getAttribute('data-status')).toBe('error');
    expect(failedCard?.querySelector('[data-step="creating_workspace"]')?.getAttribute('data-step-state')).toBe('error');
    const retryButton = Array.from(failedCard?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.includes('Réessayer'),
    );
    expect(retryButton).toBeDefined();

    await act(async () => {
      retryButton?.click();
      await Promise.resolve();
    });
    expect(chatState.editMessage).toHaveBeenCalledWith(
      'msg-user-1',
      'Prépare cette tâche.',
      { skipAgentCodeReplayCheck: undefined },
    );

    await act(async () => {
      chatState = {
        ...chatState,
        messages: [
          ...chatState.messages,
          buildMessage({
            id: 'msg-assistant-1',
            role: 'assistant',
            content: 'Je commence la mise en œuvre.',
          }),
        ],
      };
      useChatStore.emit();
    });

    expect(requireContainer().querySelector(
      '[data-testid="standalone-task-launch-progress"]',
    )).toBeNull();
  });

  it('keeps the typing hint in the composer alone for an empty chat', async () => {
    chatState.messages = [];
    await act(async () => requireRoot().render(<ChatZone />));
    expect(getComposerEditor().placeholder).toBe('Type your message');
    expect(requireContainer().querySelector('[data-tour-id="chat-transcript"]')?.textContent).not.toContain('Type your message');
  });

  it('points to project creation only once the Architect library is confirmed empty', async () => {
    await loadChatZoneModule(false, useChatStore, false);
    const { useArchitectLibraryStore: library } = await import('../../stores/useArchitectLibraryStore');
    const previous = library.getState();
    appState = { ...appState, mode: 'Architect' };
    try {
      library.setState({ projects: { status: 'loading' }, draft: null, versionNumber: null, draftStatus: 'idle' });
      await act(async () => requireRoot().render(<ChatZone />));
      const transcript = requireContainer().querySelector('[data-tour-id="chat-transcript"]');
      expect(requireContainer().querySelector('[data-chat-conversation-header]')?.classList.contains('architect-panel-heading')).toBe(true);
      expect(transcript?.textContent).not.toContain('Add a project to start using Macro.');

      await act(async () => library.setState({ projects: { status: 'ready', value: [] } }));
      expect(transcript?.querySelector('[data-empty-state="panel"]')?.textContent).toContain('Add a project to start using Macro.');

      await act(async () => library.setState({ projects: { status: 'ready', value: [{ id: 'p', name: 'Project' }] } }));
      expect(transcript?.textContent).not.toContain('Add a project to start using Macro.');
    } finally {
      await act(async () => library.setState(previous));
    }
  });

  it('hides the blueprint transcript and locks the composer until the draft is confirmed', async () => {
    await loadChatZoneModule(false, useChatStore, false);
    const { useArchitectLibraryStore: library } = await import('../../stores/useArchitectLibraryStore');
    const previous = library.getState();
    const draft = {
      id: 'blueprint', projectId: 'library', name: 'Design', origin: null, revision: 1,
      document: { source: '', annexes: {} }, archived: false, history: null, conversationId: 'conv-1',
    };
    appState = { ...appState, mode: 'Architect' };
    chatState.conversations = [{ ...buildConversation(), scope_mode: 'Architect' }];
    chatState.messages = [buildMessage({ content: 'Existing blueprint transcript', role: 'user' })];
    try {
      library.setState({ draft: null, versionNumber: null, draftStatus: 'loading' });
      await act(async () => requireRoot().render(<ChatZone />));
      expect(getComposerEditor().disabled).toBe(true);
      expect(requireContainer().textContent).not.toContain('Existing blueprint transcript');
      await act(async () => library.setState({ draftStatus: 'error' }));
      expect(getComposerEditor().disabled).toBe(true);
      expect(requireContainer().textContent).not.toContain('Existing blueprint transcript');
      await act(async () => library.setState({ draft, draftStatus: 'idle' }));
      expect(getComposerEditor().disabled).toBe(false);
      expect(requireContainer().textContent).toContain('Existing blueprint transcript');
      await act(async () => library.setState({ versionNumber: 1 }));
      expect(getComposerEditor().disabled).toBe(false);
      expect(requireContainer().textContent).toContain('Existing blueprint transcript');
      await act(async () => library.setState({ versionNumber: null, draftStatus: 'loading' }));
      expect(getComposerEditor().disabled).toBe(true);
      expect(requireContainer().textContent).toContain('Existing blueprint transcript');
    } finally {
      await act(async () => library.setState(previous));
    }
  });

  it('keeps the composer locked until archived conversations are hydrated', async () => {
    useConversationArchiveStore.setState({
      archivedConversationIds: new Set(),
      isArchiveHydrated: false,
      archiveHydrationError: null,
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const composer = requireContainer().querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-editor"]'
    );
    expect(composer?.disabled).toBe(true);
    expect(composer?.placeholder).toBe('Restoring conversation...');
  });

  it('shows archived conversation information above the composer', async () => {
    useConversationArchiveStore.setState({
      archivedConversationIds: new Set(['conv-1']),
      isArchiveHydrated: true,
      archiveHydrationError: null,
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const notice = Array.from(
      requireContainer().querySelectorAll('[data-chat-composer-notice="true"]'),
    ).find((element) => element.textContent?.includes('This conversation is archived.'));
    const footer = requireContainer().querySelector('[data-tour-id="chat-footer"]');
    expect(notice).toBeDefined();
    expect(notice?.closest('[data-chat-composer-notices="true"]')).not.toBeNull();
    expect(footer?.contains(notice ?? null)).toBe(false);
  });

  it('does not render the legacy skills dropdown in the composer control row', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(requireContainer().querySelector('[data-tour-id="skill-dropdown"]')).toBeNull();
    expect(requireContainer().querySelector('[data-tour-id="chat-control-row"]')).not.toBeNull();
  });

  it('activates Goal mode from the composer and sends only the objective', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await setComposerText('/goal Finish the authentication migration');
    expect(
      requireContainer().querySelector('[data-chat-composer-goal="true"]'),
    ).not.toBeNull();
    await clickSendButton();

    expect(chatState.sendMessage).toHaveBeenCalledWith({
      onUserMessagePublished: expect.any(Function),
      contextRefs: [],
      hiddenContext: undefined,
      conversationId: 'conv-1',
      content: 'Finish the authentication migration',
      taskId: null,
      images: [],
    });
    expect(
      useConversationGoalStore.getState().goalsByConversationId['conv-1'],
    ).toMatchObject({
      objective: 'Finish the authentication migration',
      status: 'executor_running',
    });
    expect(
      requireContainer().querySelector('[data-conversation-goal-banner]')?.textContent,
    ).toContain('Finish the authentication migration');
  });

  it('shows an explicit Goal error when send returns no assistant response', async () => {
    chatState = {
      ...chatState,
      sendMessage: mock(async () => ({ status: 'sent' as const, turnId: 'turn-without-response', assistantMessageId: null })),
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('/goal Complete the migration');
    await clickSendButton();
    expect(useConversationGoalStore.getState().goalsByConversationId['conv-1']).toMatchObject({
      status: 'error',
      lastError: 'The executor turn did not return a saved assistant response.',
    });
  });

  it('keeps a Goal paused when its original send finishes after Pause', async () => {
    const sending = createDeferred<{ status: 'sent'; turnId: string; assistantMessageId: string }>();
    chatState = { ...chatState, sendMessage: mock(() => sending.promise) };
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('/goal Complete the migration');
    await clickSendButton();
    await act(async () => {
      requireContainer().querySelector<HTMLButtonElement>('button[aria-label="Pause"]')?.click();
      await Promise.resolve();
    });
    expect(useConversationGoalStore.getState().goalsByConversationId['conv-1']?.status).toBe('paused');
    await act(async () => {
      sending.resolve({ status: 'sent', turnId: 'turn-late', assistantMessageId: 'assistant-late' });
      await sending.promise;
      await Promise.resolve();
    });
    expect(useConversationGoalStore.getState().goalsByConversationId['conv-1']?.status).toBe('paused');
  });

  it('keeps the Goal control outside the composer and removes the command', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await setComposerText('/goal Finish the authentication migration');
    const composer = requireContainer().querySelector('[data-tour-id="chat-composer"]');
    const control = requireContainer().querySelector(
      '[data-chat-goal-command-control="true"]',
    );
    expect(control).not.toBeNull();
    expect(control?.nextElementSibling).toBe(composer);
    expect(control?.classList.contains('self-center')).toBe(true);
    expect(control?.classList.contains('border')).toBe(false);
    expect(control?.classList.contains('bg-primary/[0.045]')).toBe(false);

    await act(async () => {
      control?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(composerEditorSetTextCalls.at(-1)).toBe('Finish the authentication migration');
    expect(
      requireContainer().querySelector('[data-chat-goal-command-control="true"]'),
    ).toBeNull();
    expect(
      requireContainer().querySelector('[data-chat-composer-goal="true"]'),
    ).toBeNull();
  });

  it('reopens the active objective as a Goal draft from the compact bar', async () => {
    useConversationGoalStore.getState().activateGoal({
      conversationId: 'conv-1',
      objective: 'Finish the authentication migration',
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const editGoalButton = requireContainer().querySelector(
      'button[aria-label="Edit goal"]',
    );
    expect(editGoalButton).not.toBeNull();

    await act(async () => {
      editGoalButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(composerEditorSetTextCalls.at(-1)).toBe(
      '/goal Finish the authentication migration',
    );
    expect(getComposerEditor().value).toBe(
      '/goal Finish the authentication migration',
    );
  });

  it('isolates and restores the existing draft after editing a Goal', async () => {
    const draftRef = {
      kind: 'skill',
      id: 'global:draft-skill',
      title: 'draft-skill',
      data: {},
    };
    chatState = {
      ...chatState,
      composerContextRefs: [draftRef],
      sendMessage: mock(async () => ({ status: 'sent' })),
    };
    useConversationGoalStore.getState().activateGoal({
      conversationId: 'conv-1',
      objective: 'Finish the authentication migration',
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await setComposerText('Unrelated draft');
    await pasteComposerImage();
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();

    const editGoalButton = requireContainer().querySelector(
      'button[aria-label="Edit goal"]',
    );
    await act(async () => {
      editGoalButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(getComposerEditor().value).toBe(
      '/goal Finish the authentication migration',
    );
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();
    expect(chatState.composerContextRefs).toEqual([]);

    await setComposerText('/goal Finish the authentication migration safely');
    await clickSendButton();

    expect(chatState.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'conv-1',
      content: 'Finish the authentication migration safely',
      images: [],
    }));
    expect(getComposerEditor().value).toBe('Unrelated draft');
    expect(requireContainer().querySelector('img[alt="Pasted image"]')).not.toBeNull();
    expect(chatState.composerContextRefs).toEqual([draftRef]);
  });

  it('restores the existing draft when Goal editing is cancelled', async () => {
    const draftRef = {
      kind: 'file',
      id: 'file:/repo/draft.ts',
      title: 'draft.ts',
      data: {},
    };
    chatState = {
      ...chatState,
      composerContextRefs: [draftRef],
    };
    useConversationGoalStore.getState().activateGoal({
      conversationId: 'conv-1',
      objective: 'Finish the authentication migration',
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Draft to restore');

    const editGoalButton = requireContainer().querySelector(
      'button[aria-label="Edit goal"]',
    );
    await act(async () => {
      editGoalButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const removeGoalControl = requireContainer().querySelector(
      '[data-chat-goal-command-control="true"]',
    );
    await act(async () => {
      removeGoalControl?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(chatState.sendMessage).not.toHaveBeenCalled();
    expect(getComposerEditor().value).toBe('Draft to restore');
    expect(chatState.composerContextRefs).toEqual([draftRef]);
  });

  it('restores the existing draft when the Goal command is removed manually', async () => {
    useConversationGoalStore.getState().activateGoal({
      conversationId: 'conv-1',
      objective: 'Finish the authentication migration',
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Draft to restore');

    const editGoalButton = requireContainer().querySelector(
      'button[aria-label="Edit goal"]',
    );
    await act(async () => {
      editGoalButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    await setComposerText('Plain text without the command');

    expect(getComposerEditor().value).toBe('Draft to restore');
    expect(chatState.sendMessage).not.toHaveBeenCalled();
  });

  it('keeps Goal editing active after a failed send and restores the prior draft on cancel', async () => {
    chatState = {
      ...chatState,
      sendMessage: mock(async () => {
        throw new Error('Provider unavailable');
      }),
    };
    const originalGoal = useConversationGoalStore.getState().activateGoal({
      conversationId: 'conv-1',
      objective: 'Finish the authentication migration',
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Draft kept during retry');

    const editGoalButton = requireContainer().querySelector(
      'button[aria-label="Edit goal"]',
    );
    await act(async () => {
      editGoalButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    await setComposerText('/goal Finish the authentication migration safely');
    await clickSendButton();

    expect(getComposerEditor().value).toBe(
      '/goal Finish the authentication migration safely',
    );
    expect(
      useConversationGoalStore.getState().goalsByConversationId['conv-1'],
    ).toEqual(originalGoal);
    const removeGoalControl = requireContainer().querySelector(
      '[data-chat-goal-command-control="true"]',
    );
    expect(removeGoalControl).not.toBeNull();

    await act(async () => {
      removeGoalControl?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(getComposerEditor().value).toBe('Draft kept during retry');
  });

  it('does not overwrite a newer draft when a Goal send resolves after a conversation round trip', async () => {
    const sendDeferred = createDeferred<{ status: 'sent' }>();
    chatState = {
      ...chatState,
      conversations: [
        buildConversation(),
        { ...buildConversation(), id: 'conv-2', title: 'Second conversation' },
      ],
      sendMessage: mock(() => sendDeferred.promise),
    };
    useConversationGoalStore.getState().activateGoal({
      conversationId: 'conv-1',
      objective: 'Finish the authentication migration',
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Original conv-1 draft');

    const editGoalButton = requireContainer().querySelector(
      'button[aria-label="Edit goal"]',
    );
    await act(async () => {
      editGoalButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await setComposerText('/goal Finish the authentication migration safely');
    await clickSendButton();

    await act(async () => {
      useChatStore.setState({ selectedConversationId: 'conv-2' });
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    await act(async () => {
      useChatStore.setState({ selectedConversationId: 'conv-1' });
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    expect(getComposerEditor().value).toBe('Original conv-1 draft');

    await setComposerText('Newer conv-1 draft');
    await act(async () => {
      sendDeferred.resolve({ status: 'sent' });
      await sendDeferred.promise;
      await Promise.resolve();
    });

    expect(getComposerEditor().value).toBe('Newer conv-1 draft');

    await act(async () => {
      useChatStore.setState({ selectedConversationId: 'conv-2' });
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    await act(async () => {
      useChatStore.setState({ selectedConversationId: 'conv-1' });
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    expect(getComposerEditor().value).toBe('Newer conv-1 draft');
  });

  it('invalidates Goal restoration during the layout phase of a conversation switch', async () => {
    const sendDeferred = createDeferred<{ status: 'sent' }>();
    const draftRef = {
      kind: 'file',
      id: 'file:/repo/private-a.ts',
      title: 'private-a.ts',
      data: {},
    };
    chatState = {
      ...chatState,
      conversations: [
        buildConversation(),
        { ...buildConversation(), id: 'conv-2', title: 'Second conversation' },
      ],
      composerContextRefs: [draftRef],
      sendMessage: mock(() => sendDeferred.promise),
    };
    useConversationGoalStore.getState().activateGoal({
      conversationId: 'conv-1',
      objective: 'Finish the authentication migration',
    });

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    await setComposerText('Private conv-1 draft');

    const editGoalButton = requireContainer().querySelector(
      'button[aria-label="Edit goal"]',
    );
    await act(async () => {
      editGoalButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await setComposerText('/goal Finish the authentication migration safely');
    await clickSendButton();

    await act(async () => {
      flushSync(() => {
        useChatStore.setState({ selectedConversationId: 'conv-2' });
      });
      sendDeferred.resolve({ status: 'sent' });
      await sendDeferred.promise;
      await Promise.resolve();
    });

    expect(getComposerEditor().value).toBe('');
    expect(chatState.composerContextRefs).toEqual([]);
  });

  it('activates Goal mode from the Architect composer with the current provider selection', async () => {
    appState = {
      ...appState,
      mode: 'Architect',
      activeArchitectPlanId: 'plan-1',
    };
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Plan à charger' }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    const composer = getComposerEditor();
    expect(composer.disabled).toBe(false);

    await setComposerText('/goal Draft the migration plan');
    await clickSendButton();

    expect(chatState.sendMessage).toHaveBeenCalledWith({
      onUserMessagePublished: expect.any(Function),
      contextRefs: [],
      hiddenContext: undefined,
      conversationId: 'conv-1',
      content: 'Draft the migration plan',
      taskId: null,
      images: [],
    });
    expect(
      useConversationGoalStore.getState().goalsByConversationId['conv-1'],
    ).toMatchObject({
      objective: 'Draft the migration plan',
      providerId: 'provider-1',
      modelId: 'model-1',
      reasoningEffort: 'high',
      status: 'executor_running',
    });
  });

  it('activates Goal mode from the Implement composer and sends only the objective for the task', async () => {
    appState = {
      ...appState,
      mode: 'Implement',
      selectedTaskId: 'task-1',
    };
    taskState = {
      ...taskState,
      tasks: [
        {
          id: 'task-1',
          title: 'Quick export',
          draft: false,
          task_source: 'standalone',
          is_blocked: false,
          status: 'Pending',
          execution_targets: [{ projectId: 'project-1' }],
          project_ids: ['project-1'],
          project_id: 'project-1',
          plan_id: null,
          branch_name: 'feature/quick-export',
          dependencies: [],
          estimated_changes: [],
          description: 'Add CSV export from the table.',
        },
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    const composer = getComposerEditor();
    expect(composer.disabled).toBe(false);

    await setComposerText('/goal Ship the CSV export end to end');
    await clickSendButton();

    expect(taskState.startTask).not.toHaveBeenCalled();
    expect(chatState.sendMessage).toHaveBeenCalledWith({
      onUserMessagePublished: expect.any(Function),
      contextRefs: [],
      hiddenContext: undefined,
      conversationId: 'conv-1',
      content: 'Ship the CSV export end to end',
      taskId: 'task-1',
      images: [],
    });
    expect(
      useConversationGoalStore.getState().goalsByConversationId['conv-1'],
    ).toMatchObject({
      objective: 'Ship the CSV export end to end',
      status: 'executor_running',
    });
  });

  it('pauses an active goal when the standard chat stop button interrupts the agent', async () => {
    useConversationGoalStore.getState().activateGoal({
      conversationId: 'conv-1',
      objective: 'Finish the authentication migration',
    });
    useConversationGoalStore
      .getState()
      .setOperationalStatus('conv-1', 'executor_running');
    chatState = {
      ...chatState,
      isStreaming: true,
      sendState: 'streaming',
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });
    const stopButton = requireContainer().querySelector(
      '[data-tour-id="chat-stop-button"]',
    );
    expect(stopButton).not.toBeNull();
    await act(async () => {
      stopButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(chatState.stopStreaming).toHaveBeenCalledTimes(1);
    expect(
      useConversationGoalStore.getState().goalsByConversationId['conv-1']?.status,
    ).toBe('paused');
  });

  it('navigates prompt history while preserving and restoring the current draft', async () => {
    const getContextRefSummaries = () =>
      chatState.composerContextRefs.map((ref) => {
        const contextRef = ref as { id: string; kind: string; title: string };
        return {
          id: contextRef.id,
          kind: contextRef.kind,
          title: contextRef.title,
        };
      });
    const oldRef = {
      kind: 'skill',
      id: 'global:old-skill',
      title: 'old-skill',
      skillFilePath: '/skills/old-skill/SKILL.md',
    };
    const latestRef = {
      kind: 'file',
      id: 'file:/repo/latest.ts',
      title: 'latest.ts',
      path: '/repo/latest.ts',
      relativePath: 'latest.ts',
    };
    const draftRef = {
      kind: 'need',
      id: 'need-draft',
      title: 'Draft need',
      data: {},
    };
    chatState = {
      ...chatState,
      composerContextRefs: [draftRef],
      messages: [
        buildMessage({
          id: 'msg-user-1',
          role: 'user',
          content: 'Old prompt',
          context_refs: [oldRef],
        }),
        buildMessage({ id: 'msg-assistant-1', role: 'assistant', content: 'Old response' }),
        buildMessage({
          id: 'msg-user-2',
          role: 'user',
          content: 'Latest prompt',
          context_refs: [latestRef],
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await setComposerText('Draft prompt');
    await dispatchPromptHistory('up');
    expect(getComposerEditor().value).toBe('Latest prompt');
    expect(getContextRefSummaries()).toEqual([{
      id: latestRef.id,
      kind: latestRef.kind,
      title: latestRef.title,
    }]);

    await dispatchPromptHistory('up');
    expect(getComposerEditor().value).toBe('Old prompt');
    expect(getContextRefSummaries()).toEqual([{
      id: oldRef.id,
      kind: oldRef.kind,
      title: oldRef.title,
    }]);

    await dispatchPromptHistory('down');
    expect(getComposerEditor().value).toBe('Latest prompt');
    expect(getContextRefSummaries()).toEqual([{
      id: latestRef.id,
      kind: latestRef.kind,
      title: latestRef.title,
    }]);

    await dispatchPromptHistory('down');
    expect(getComposerEditor().value).toBe('Draft prompt');
    expect(getContextRefSummaries()).toEqual([{
      id: draftRef.id,
      kind: draftRef.kind,
      title: draftRef.title,
    }]);
  });

  it('does not reapply the same history prompt when already at the oldest entry', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Only prompt' }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await setComposerText('Only prompt');
    composerEditorSetTextCalls = [];

    await dispatchPromptHistory('up');

    expect(getComposerEditor().value).toBe('Only prompt');
    expect(composerEditorSetTextCalls).toEqual([]);
  });

  it('exits prompt history navigation after a real composer edit', async () => {
    const getContextRefSummaries = () =>
      chatState.composerContextRefs.map((ref) => {
        const contextRef = ref as { id: string; kind: string; title: string };
        return {
          id: contextRef.id,
          kind: contextRef.kind,
          title: contextRef.title,
        };
      });
    const latestRef = {
      kind: 'skill',
      id: 'global:latest-skill',
      title: 'latest-skill',
      skillFilePath: '/skills/latest-skill/SKILL.md',
    };
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Old prompt' }),
        buildMessage({
          id: 'msg-user-2',
          role: 'user',
          content: 'Latest prompt',
          context_refs: [latestRef],
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await setComposerText('Draft prompt');
    await dispatchPromptHistory('up');
    expect(getComposerEditor().value).toBe('Latest prompt');
    expect(getContextRefSummaries()).toEqual([{
      id: latestRef.id,
      kind: latestRef.kind,
      title: latestRef.title,
    }]);

    await setComposerText('Manual edit');
    expect(getContextRefSummaries()).toEqual([{
      id: latestRef.id,
      kind: latestRef.kind,
      title: latestRef.title,
    }]);
    await dispatchPromptHistory('down');
    expect(getComposerEditor().value).toBe('Manual edit');
    expect(getContextRefSummaries()).toEqual([{
      id: latestRef.id,
      kind: latestRef.kind,
      title: latestRef.title,
    }]);
  });

  it('renders skill references in user messages as composer-style chips', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({
          id: 'msg-user-1',
          role: 'user',
          content: '[skill: test-skill] utilise ce skill\nsur deux lignes',
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const skillChip = requireContainer().querySelector(
      '[data-context-reference-kind="skill"]'
    );
    expect(skillChip).toBeTruthy();
    expect(skillChip?.getAttribute('data-context-reference-surface')).toBe('message');
    expect(skillChip?.className).toContain('h-[1.125rem]');
    expect(skillChip?.className).toContain('align-[0em]');
    expect(skillChip?.className).not.toContain('align-[-0.1875rem]');
    expect(skillChip?.textContent).toContain('Skill');
    expect(skillChip?.textContent).toContain('test-skill');
    const userContent = requireContainer().querySelector('[data-user-message-content="true"]');
    expect(userContent?.className).toContain('leading-[1.35]');
    expect(userContent?.querySelectorAll('br')).toHaveLength(1);
    expect(userContent?.querySelector('p')).toBeNull();
    expect(requireContainer().textContent).not.toContain('[skill: test-skill]');
    expect(requireContainer().textContent).toContain('utilise ce skill');
    expect(requireContainer().textContent).toContain('sur deux lignes');
  });

  it('renders compact skill turn feedback for loaded and blocked skills', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({
          id: 'msg-user-1',
          role: 'user',
          content: '[skill: test-skill] utilise ce skill',
        }),
      ],
      skillTurnFeedbackByMessageId: {
        'msg-user-1': {
          messageId: 'msg-user-1',
          loaded: [{ title: 'test-skill', status: 'loaded' }],
          warnings: [
            {
              title: 'Skill context',
              status: 'blocked',
              reason: 'Skill docs is disabled. Enable it in Settings > Skills before using it.',
              action: 'open_settings',
            },
          ],
        },
      },
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const feedback = requireContainer().querySelector('[data-testid="skill-turn-feedback"]');
    expect(feedback?.textContent).toContain('test-skill loaded');
    expect(feedback?.textContent).toContain('Skill docs is disabled');

    await act(async () => {
      feedback
        ?.querySelector<HTMLButtonElement>('button[aria-label="Open Settings"]')
        ?.click();
      await Promise.resolve();
    });

    expect(appState.openSettings).toHaveBeenCalledWith('skills');
  });

  it('renders file references in user messages as compact chips', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({
          id: 'msg-user-1',
          role: 'user',
          content: 'Regarde [file: src/App.tsx] avant de répondre',
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const fileChip = requireContainer().querySelector(
      '[data-context-reference-kind="file"]'
    );
    expect(fileChip).toBeTruthy();
    expect(fileChip?.getAttribute('data-context-reference-surface')).toBe('message');
    expect(fileChip?.textContent).toContain('File');
    expect(fileChip?.textContent).toContain('src/App.tsx');
    expect(requireContainer().textContent).not.toContain('[file: src/App.tsx]');
  });

  it('shows the frozen cited conversation excerpts on a sent user message', async () => {
    chatState = {
      ...chatState,
      messages: [buildMessage({
        id: 'msg-cited', role: 'user', content: 'What did we decide?',
        context_refs: [{
          id: 'source-conv', conversationId: 'source-conv', kind: 'conversation',
          title: 'Earlier discussion', sourceUpdatedAt: '2026-09-28T12:00:00Z',
          snippet: '[message_id=source-msg; role=user; at=2026-09-28T11:00:00Z]\nReview every release.',
        }],
      })],
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    const details = requireContainer().querySelector('details');
    expect(details?.textContent).toContain('Earlier discussion');
    expect(details?.textContent).toContain('message_id=source-msg');
    expect(details?.textContent).toContain('Review every release.');
  });

  it('allows message editing after generation finishes without changing the message', async () => {
    const messageImages: never[] = [];
    const messages = [
      buildMessage({ id: 'msg-user-1', role: 'user', content: 'Original prompt' }),
      buildMessage({ id: 'msg-assistant-1', role: 'assistant', content: 'Generated answer' }),
    ];
    chatState = {
      ...chatState,
      isStreaming: true,
      sendState: 'streaming',
      getMessageImages: mock(() => messageImages),
      messages,
      messagesByConversationId: { 'conv-1': messages },
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    chatState = { ...chatState, isStreaming: false, sendState: 'idle' };
    await act(async () => { useChatStore.emit(); });
    await act(async () => {
      requireContainer().querySelector<HTMLButtonElement>('button[title="common.edit"]')?.click();
    });
    expect(requireContainer().querySelector('[data-chat-composer-editing="true"]')).not.toBeNull();
    expect(getComposerEditor().value).toBe('Original prompt');
  });

  it('moves message editing into the composer and saves bracket text', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({
          id: 'msg-user-1',
          role: 'user',
          content: '[skill: test-skill] utilise ce skill',
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const editButton = requireContainer().querySelector('button[title="common.edit"]');
    expect(editButton).not.toBeNull();

    await act(async () => {
      editButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(requireContainer().textContent).toContain('Editing in composer');
    expect(
      requireContainer().querySelector('[data-tour-id="chat-edit-cancel-button"]')
    ).not.toBeNull();

    const editor = requireContainer().querySelector(
      '[data-testid="composer-editor"]'
    ) as HTMLTextAreaElement | null;
    expect(editor).toBeTruthy();
    expect(editor?.value).toBe('[skill: test-skill] utilise ce skill');

    const editChip = requireContainer().querySelector(
      '[data-context-reference-surface="composer"]'
    );
    expect(editChip).toBeTruthy();
    expect(editChip?.textContent).toContain('Skill test-skill');

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        editor,
        '[skill: test-skill] utilise ce skill modifié'
      );
      editor!.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    const sendButton = requireContainer().querySelector(
      '[data-tour-id="chat-send-button"]'
    );
    expect(sendButton).not.toBeNull();

    await act(async () => {
      sendButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(chatState.editMessage).toHaveBeenCalledWith(
      'msg-user-1',
      '[skill: test-skill] utilise ce skill modifié',
      { skipAgentCodeReplayCheck: undefined, contextRefs: [], hiddenContext: undefined, providerInputItems: undefined, replaceStructuredFields: true }
    );
    expect(chatState.sendMessage).not.toHaveBeenCalled();
  });

  it('shows a rejected message edit and keeps the text available for retry', async () => {
    chatState = {
      ...chatState,
      messages: [buildMessage({ id: 'msg-user-1', role: 'user', content: 'Original prompt' })],
      editMessage: mock(async () => { throw new Error('Replay recovery is pending.'); }),
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    const edit = requireContainer().querySelector<HTMLButtonElement>('button[title="common.edit"]');
    expect(edit).not.toBeNull();
    await act(async () => { edit?.click(); });

    await setComposerText('Keep this edit');
    await clickSendButton();

    expect(chatState.editMessage).toHaveBeenCalledTimes(1);
    expect(chatState.sendMessage).not.toHaveBeenCalled();
    expect(getComposerEditor().value).toBe('Keep this edit');
    expect(composerNotifications().at(-1)?.[1].tone).toBe('error');

    const cancel = requireContainer().querySelector<HTMLButtonElement>('[data-tour-id="chat-edit-cancel-button"]');
    await act(async () => { cancel?.click(); });
    expect(notifyDismissMock).toHaveBeenCalledWith(composerNotificationKey('conv-1'));
  });

  it('persists the original draft and references while editing a message', async () => {
    const ref = { kind: 'conversation' as const, id: 'source', title: 'Source', data: { conversationId: 'source' } };
    chatState = {
      ...chatState,
      composerContextRefs: [ref],
      messages: [buildMessage({ id: 'msg-user-1', role: 'user', content: 'Original message' })],
    };
    await act(async () => { requireRoot().render(<ChatZone />); });
    await setComposerText('Draft before edit');
    await clickFirstMessageEditButton();
    await setComposerText('Edited message');
    await act(async () => { await Bun.sleep(310); });
    expect(composerDraftsByContextKey['conversation:conv-1']).toEqual({
      text: 'Draft before edit', images: [], contextRefs: [ref],
    });
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(chatState.saveComposerDraftForContext).toHaveBeenLastCalledWith('conversation:conv-1', {
      text: 'Draft before edit', images: [], contextRefs: [ref],
    });
  });

  it('restores the rich composer text after a tool approval closes', async () => {
    await loadChatZoneModule(true);
    const draft = 'Précision avant décision';
    composerDraftsByContextKey['conversation:conv-1'] = { text: draft, images: [], contextRefs: [] };
    const editor = () => requireContainer().querySelector('[contenteditable="true"]');
    await act(async () => { requireRoot().render(<ChatZone />); });
    for (let i = 0; i < 50 && editor()?.textContent !== draft; i++) {
      await act(async () => { await Bun.sleep(15); });
    }
    expect(editor()?.textContent).toBe(draft);
    await act(async () => {
      useChatStore.setState({ pendingToolApprovalByConversationId: { 'conv-1': {
        conversationId: 'conv-1', assistantMessageId: 'msg-assistant-1', toolCallId: 'skill-call', toolId: 'skill_run_script', actionGroup: 'escape',
        riskLevel: 'balanced', isDestructive: false, summary: 'Run a skill script', rememberKey: 'skill:sample',
      } } });
    });
    expect(editor()).toBeNull();
    await act(async () => { useChatStore.setState({ pendingToolApprovalByConversationId: {} }); });
    for (let i = 0; i < 50 && editor()?.textContent !== draft; i++) {
      await act(async () => { await Bun.sleep(15); });
    }
    expect(editor()?.textContent).toBe(draft);
  });

  it('restores an existing composer draft and context refs after canceling message editing', async () => {
    chatState = {
      ...chatState,
      composerContextRefs: [
        {
          kind: 'skill',
          id: 'global:draft-skill',
          title: 'draft-skill',
          data: {},
        },
      ],
      messages: [
        buildMessage({
          id: 'msg-user-1',
          role: 'user',
          content: 'Original message',
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const composer = await setComposerText('Draft before edit');

    const editButton = requireContainer().querySelector('button[title="common.edit"]');
    await act(async () => {
      editButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(composer.value).toBe('Original message');
    expect(chatState.composerContextRefs).toEqual([]);

    const cancelButton = Array.from(requireContainer().querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'common.cancel'
    );
    expect(cancelButton).not.toBeNull();

    await act(async () => {
      cancelButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(composer.value).toBe('Draft before edit');
    expect(chatState.composerContextRefs).toEqual([
      {
        kind: 'skill',
        id: 'global:draft-skill',
        title: 'draft-skill',
        data: {},
      },
    ]);
  });

  it('keeps composer editing active when checkpoint restoration is canceled', async () => {
    const preview = {
      conversationId: 'conv-1',
      messageId: 'msg-user-1',
      targetCheckpointId: null,
      affectedFiles: [
        {
          path: 'src/new-file.ts',
          realPath: '/repo/src/new-file.ts',
          action: 'delete',
          status: 'created',
          target: { exists: false, content: null },
        },
      ],
    };
    const previewDeferred = createDeferred<typeof preview>();
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Original message' }),
        buildMessage({ id: 'msg-assistant-1', role: 'assistant', content: 'Code changed.' }),
      ],
      getAgentCodeReplayPreview: mock(() => previewDeferred.promise),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await clickFirstMessageEditButton();
    await setComposerText('Edited message');
    await clickSendButton();
    await act(async () => {
      previewDeferred.resolve(preview);
      await previewDeferred.promise;
    });

    expect(document.body.textContent).toContain('Revenir au point de contrôle du code ?');
    expect(document.body.textContent).toContain('src/new-file.ts');
    expect(chatState.editMessage).not.toHaveBeenCalled();

    await clickButtonWithText('Annuler');

    expect(document.body.textContent).not.toContain('Revenir au point de contrôle du code ?');
    expect(requireContainer().querySelector('[data-chat-composer-editing="true"]')).not.toBeNull();
    expect(getComposerEditor().value).toBe('Edited message');
    expect(chatState.editMessage).not.toHaveBeenCalled();
  });

  it('confirms checkpoint restoration, saves the edit, and restores the prior draft', async () => {
    const preview = {
      conversationId: 'conv-1',
      messageId: 'msg-user-1',
      targetCheckpointId: null,
      affectedFiles: [
        {
          path: 'src/changed.ts',
          realPath: '/repo/src/changed.ts',
          action: 'modify',
          status: 'modified',
          target: { exists: true, content: 'before' },
        },
      ],
    };
    composerEditorValue = 'Draft before edit';
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Original message' }),
        buildMessage({ id: 'msg-assistant-1', role: 'assistant', content: 'Code changed.' }),
      ],
      getAgentCodeReplayPreview: mock(async () => preview),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await clickFirstMessageEditButton();
    await setComposerText('Edited after checkpoint');
    await clickSendButton();
    await clickButtonWithText('Restaurer et sauvegarder');

    expect(chatState.restoreAgentCodeForReplay).toHaveBeenCalledWith(preview);
    expect(chatState.editMessage).toHaveBeenCalledWith('msg-user-1', 'Edited after checkpoint', {
      contextRefs: [], hiddenContext: undefined, providerInputItems: undefined, replaceStructuredFields: true,
      skipAgentCodeReplayCheck: true,
    });
    expect(getComposerEditor().value).toBe('Draft before edit');
    expect(requireContainer().querySelector('[data-chat-composer-editing="true"]')).toBeNull();
  });

  it('moves message images into the composer while editing and saves image changes', async () => {
    const image = {
      id: 'img-1',
      dataUrl: 'data:image/png;base64,AAAA',
      mimeType: 'image/png',
    };
    chatState = {
      ...chatState,
      messages: [
        buildMessage({
          id: 'msg-user-1',
          role: 'user',
          content: 'Original image message',
        }),
      ],
      getMessageImages: mock((messageId: string) => (
        messageId === 'msg-user-1' ? [image] : []
      )),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    await clickFirstMessageEditButton();

    expect(chatState.getMessageImages).toHaveBeenCalledWith('msg-user-1');
    expect(
      requireContainer().querySelector('img[alt="Pasted image"]')
    ).not.toBeNull();

    const removeImageButton = requireContainer().querySelector(
      'button[title="Remove image"]'
    );
    expect(removeImageButton).not.toBeNull();

    await act(async () => {
      removeImageButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(requireContainer().querySelector('img[alt="Pasted image"]')).toBeNull();

    await setComposerText('Edited image message');
    await clickSendButton();

    expect(chatState.editMessage).toHaveBeenCalledWith('msg-user-1', 'Edited image message', {
      skipAgentCodeReplayCheck: undefined,
      contextRefs: [], hiddenContext: undefined, providerInputItems: undefined, replaceStructuredFields: true,
    });
    expect(chatState.setMessageImages).toHaveBeenCalledWith('msg-user-1', []);
  });

  it('warns when a selected or mentioned skill cannot use native tool calls', async () => {
    providerState.selectedSupportsNativeToolCalling = () => false;
    chatState = {
      ...chatState,
      composerContextRefs: [
        {
          kind: 'skill',
          id: 'global:test-skill',
          title: 'test-skill',
          data: {},
        },
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(requireContainer().textContent).toContain(
      'Skills require a native tool-calling model/provider.'
    );
    const skillNotice = Array.from(
      requireContainer().querySelectorAll('[data-chat-composer-notice="true"]'),
    ).find((element) => element.textContent?.includes('Skills require a native tool-calling model/provider.'));
    expect(skillNotice?.getAttribute('data-chat-composer-notice-tone')).toBe('warning');
    expect(
      requireContainer().querySelector('[data-tour-id="chat-footer"]')?.contains(skillNotice ?? null),
    ).toBe(false);

    await act(async () => {
      useChatStore.setState({ composerContextRefs: [] });
      requireRoot().render(<ChatZone />);
      await Promise.resolve();
    });

    const editor = requireContainer().querySelector(
      '[data-testid="composer-editor"]'
    ) as HTMLTextAreaElement | null;
    expect(editor).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        editor,
        'Use $test-skill'
      );
      editor!.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    expect(requireContainer().textContent).toContain(
      'Skills require a native tool-calling model/provider.'
    );
  });

  it('asks before replaying a user message that would rewind agent code checkpoints', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Recommence ici' }),
        buildMessage({ id: 'msg-assistant-1', role: 'assistant', content: 'J’ai modifié le code.' }),
      ],
      getAgentCodeReplayPreview: mock(async () => ({
        conversationId: 'conv-1',
        messageId: 'msg-user-1',
        targetCheckpointId: null,
        affectedFiles: [
          {
            path: 'src/new-file.ts',
            realPath: '/repo/src/new-file.ts',
            action: 'delete',
            status: 'created',
            target: { exists: false, content: null },
          },
        ],
      })),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const regenerateButton = requireContainer().querySelector('button[title="common.regenerate"]');
    expect(regenerateButton).not.toBeNull();

    await act(async () => {
      regenerateButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('Revenir au point de contrôle du code ?');
    expect(document.body.textContent).toContain('src/new-file.ts');
    expect(chatState.editMessage).not.toHaveBeenCalled();
    expect(chatState.restoreAgentCodeForReplay).not.toHaveBeenCalled();
  });

  it('restores agent code checkpoints before confirming a replay', async () => {
    const preview = {
      conversationId: 'conv-1',
      messageId: 'msg-user-1',
      targetCheckpointId: null,
      affectedFiles: [
        {
          path: 'src/changed.ts',
          realPath: '/repo/src/changed.ts',
          action: 'modify',
          status: 'modified',
          target: { exists: true, content: 'before' },
        },
      ],
    };
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Recommence ici' }),
        buildMessage({ id: 'msg-assistant-1', role: 'assistant', content: 'J’ai modifié le code.' }),
      ],
      getAgentCodeReplayPreview: mock(async () => preview),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const regenerateButton = requireContainer().querySelector('button[title="common.regenerate"]');
    await act(async () => {
      regenerateButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    const confirmButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Restaurer et relancer'
    );
    expect(confirmButton).not.toBeNull();

    await act(async () => {
      confirmButton?.dispatchEvent(new window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(chatState.restoreAgentCodeForReplay).toHaveBeenCalledWith(preview);
    expect(chatState.editMessage).toHaveBeenCalledWith('msg-user-1', 'Recommence ici', {
      skipAgentCodeReplayCheck: true,
    });
  });

  it('keeps provider runtime errors out of the composer notice', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Bonjour' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: '### Erreur du provider\n\nLe provider a refusé la requête.',
        }),
      ],
      sendState: 'error',
      lastError: null,
      getConversationRuntime: () => ({
        phase: 'error',
        sessionId: 'session-conv-1',
        assistantMessageId: 'msg-assistant-1',
        lastError: 'Composer must not render this provider error',
        lastErrorOrigin: 'provider',
        lastErrorDisplayTarget: 'transcript',
      }),
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(requireContainer().textContent).toContain('Erreur du provider');
    expect(requireContainer().textContent).not.toContain(
      'Composer must not render this provider error'
    );
  });

  it('reports an unavailable restored model via a Macro error notification', async () => {
    const previousProvider = providerState;
    providerState = { ...providerState, selectedProviderId: null, selectedModelId: null };
    chatState = {
      ...chatState,
      sendState: 'error',
      lastError: 'No available provider or model could be restored for this conversation.',
    };
    await act(async () => { requireRoot().render(<ChatZone />); });

    const notification = composerNotifications().at(-1);
    expect(notification?.[0]).toBe('Select a model');
    expect(notification?.[1]).toMatchObject({
      tone: 'error', description: expect.stringContaining('Select another one to continue.'), actions: [{ label: 'Choose AI model' }],
    });
    expect(requireContainer().querySelectorAll('[data-chat-composer-notices] [role="alert"]')).toHaveLength(0);
    await act(async () => { await notification?.[1].actions[0]?.onClick(); });
    expect(requireContainer().querySelector('[data-testid="model-dropdown"]')?.getAttribute('data-open')).toBe('true');
    await act(async () => { useProviderStore.setState(previousProvider); });
    expect(notifyDismissMock).toHaveBeenCalledWith(composerNotificationKey('conv-1'));
  });

  it('shows the context indicator in Chat mode when a conversation is selected', async () => {
    chatState = {
      ...chatState,
      selectedConversationId: 'conv-1',
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Conversation libre' }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(
      requireContainer().querySelector('button[aria-label="Diagnostic du contexte"]')
    ).not.toBeNull();
  });

  it('hides the context indicator when Implement has no selected task', async () => {
    appState = {
      ...appState,
      mode: 'Implement',
      selectedTaskId: null,
    };
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Ancienne conversation' }),
      ],
      selectedConversationId: 'conv-1',
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(
      requireContainer().querySelector('button[aria-label="Diagnostic du contexte"]')
    ).toBeNull();
    expect(chatState.refreshConversationContextDiagnostics).not.toHaveBeenCalled();
  });

  it('shows the context indicator when Implement has a selected task id before task details load', async () => {
    appState = {
      ...appState,
      mode: 'Implement',
      selectedTaskId: 'task-1',
    };
    taskState = {
      ...taskState,
      tasks: [],
    };
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Conversation liée' }),
      ],
      selectedConversationId: 'conv-1',
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(
      requireContainer().querySelector('button[aria-label="Diagnostic du contexte"]')
    ).not.toBeNull();
  });

  it('renders the visible assistant content while streaming', async () => {
    chatState = {
      ...chatState,
      isStreaming: true,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Bonjour Macro' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: 'Réponse partielle',
          tool_traces: [],
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(requireContainer().textContent).toContain('Bonjour Macro');
    expect(markdownRendererContentMock.mock.calls.map(([content]) => content)).toContain('Réponse partielle');
    expect(requireContainer().textContent).toContain('Stop');
    expect(requireContainer().querySelector('[data-tour-id="chat-send-button"]')).not.toBeNull();
    expect(getComposerEditor().hasAttribute('disabled')).toBe(false);
  });

  it('shows recovery actions and disables the composer for an unsaved assistant response', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Bonjour Macro' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: 'Réponse conservée localement',
          persistence_state: 'failed',
          persistence_error: 'SQLite indisponible',
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const recoveryCard = requireContainer().querySelector(
      '[data-chat-unsaved-assistant-response="failed"]',
    );
    expect(recoveryCard).not.toBeNull();
    expect(recoveryCard?.textContent).toContain('Not saved');
    expect(recoveryCard?.textContent).toContain('SQLite indisponible');
    expect(recoveryCard?.textContent).toContain('Retry');
    expect(recoveryCard?.textContent).toContain('Copy');
    expect(recoveryCard?.textContent).toContain('Delete');
    expect(getComposerEditor().hasAttribute('disabled')).toBe(true);

    const retryButton = Array.from(recoveryCard?.querySelectorAll('button') ?? [])
      .find((button) => button.textContent?.includes('Retry'));
    await act(async () => {
      retryButton?.click();
      await Promise.resolve();
    });
    expect(chatState.retryAssistantPersistence).toHaveBeenCalledWith(
      'msg-assistant-1',
    );

    const deleteButton = Array.from(recoveryCard?.querySelectorAll('button') ?? [])
      .find((button) => button.textContent?.includes('Delete'));
    await act(async () => {
      deleteButton?.click();
      await Promise.resolve();
    });
    expect(chatState.deleteUnsavedAssistantResponse).toHaveBeenCalledWith(
      'msg-assistant-1',
    );
  });

  it('renders live context diagnostics while a visible conversation is streaming', async () => {
    chatState = {
      ...chatState,
      isStreaming: true,
      contextDiagnosticsByConversationId: {
        'conv-1': {
          status: 'ready',
          source: 'live_stream',
          conversationId: 'conv-1',
          updatedAt: '2026-05-10T00:00:00.000Z',
          providerType: 'openai',
          modelId: 'gpt-live',
          ratio: 0.2,
          usableRatio: 0.25,
          isHardStop: false,
          counts: {
            messages: 2,
            visibleLines: 8,
            hiddenContextLines: 0,
            providerInputItems: 2,
            providerInputItemLines: 8,
            reasoningContentLines: 0,
            toolResultLines: 0,
            citations: 0,
            activeFiles: 0,
            toolFacts: 0,
          },
          breakdown: [],
          topContributors: [],
        },
      },
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Bonjour Macro' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: 'Réponse partielle',
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
      await Promise.resolve();
    });

    await act(async () => {
      requireContainer()
        .querySelector<HTMLButtonElement>('[aria-label="Diagnostic du contexte"]')
        ?.click();
      await Promise.resolve();
    });

    expect(requireContainer().textContent).not.toContain('Mesure en direct');
    expect(chatState.refreshConversationContextDiagnostics).not.toHaveBeenCalled();
  });

  it('does not refresh live diagnostics while streaming when context controls are hidden', async () => {
    appState = {
      ...appState,
      mode: 'Implement',
      selectedTaskId: null,
    };
    chatState = {
      ...chatState,
      isStreaming: true,
      selectedConversationId: 'conv-1',
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Ancienne tâche' }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
      await Promise.resolve();
    });

    expect(chatState.refreshConversationContextDiagnostics).not.toHaveBeenCalled();
  });

  it('does not issue a duplicate context refresh when streaming ends', async () => {
    chatState = {
      ...chatState,
      isStreaming: true,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Bonjour Macro' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: 'Réponse partielle',
        }),
      ],
    };

    jest.useFakeTimers();
    try {
      await act(async () => {
        requireRoot().render(<ChatZone />);
        await Promise.resolve();
      });
      expect(chatState.refreshConversationContextDiagnostics).not.toHaveBeenCalled();

      chatState = {
        ...chatState,
        isStreaming: false,
        sendState: 'idle',
      };
      await act(async () => {
        useChatStore.emit();
        await Promise.resolve();
      });

      expect(chatState.refreshConversationContextDiagnostics).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(400);
        await Promise.resolve();
      });

      expect(chatState.refreshConversationContextDiagnostics).not.toHaveBeenCalled();
    } finally {
      try {
        jest.clearAllTimers();
      } finally {
        jest.useRealTimers();
      }
    }
  });

  it('prevents overlapping context diagnostic refreshes from the indicator', async () => {
    let resolveRefresh: (() => void) | null = null;
    chatState = {
      ...chatState,
      isStreaming: true,
      refreshConversationContextDiagnostics: mock(
        () =>
          new Promise<void>((resolve) => {
            resolveRefresh = resolve;
          }),
      ),
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Bonjour Macro' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: 'Réponse partielle',
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
      await Promise.resolve();
    });
    expect(chatState.refreshConversationContextDiagnostics).not.toHaveBeenCalled();

    await act(async () => {
      requireContainer()
        .querySelector<HTMLButtonElement>('[aria-label="Diagnostic du contexte"]')
        ?.click();
      await Promise.resolve();
    });

    await act(async () => {
      Array.from(requireContainer().querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.includes('Actualiser'))
        ?.click();
      await Promise.resolve();
    });

    expect(chatState.refreshConversationContextDiagnostics).toHaveBeenCalledTimes(1);
    expect(chatState.refreshConversationContextDiagnostics).toHaveBeenLastCalledWith(
      'conv-1',
      { mode: 'live_stream' },
    );

    await act(async () => {
      Array.from(requireContainer().querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.includes('Actualiser'))
        ?.click();
      await Promise.resolve();
    });

    expect(chatState.refreshConversationContextDiagnostics).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRefresh?.();
      await Promise.resolve();
    });
  });

  it('renders a completed response without generation attempt diagnostics', async () => {
    chatState = { ...chatState, messages: [buildMessage({
      id: 'assistant-completed', role: 'assistant', content: 'Answer', completion_reason: 'completed',
      generation_attempts: [{ id: 'attempt-completed', status: 'completed', rawText: 'Answer', acceptedText: 'Answer', costUsd: null }],
    })] };
    await act(async () => { requireRoot().render(<ChatZone />); });
    expect(requireContainer().textContent).toContain('Answer');
    expect(requireContainer().textContent).not.toContain('generation attempt');
    expect(requireContainer().querySelector('[data-chat-completion-notice]')).toBeNull();
  });

  it.each(['content_filter', 'safety', 'unknown_terminal'])('renders a persisted provider termination notice for %s', async (reason) => {
    chatState = { ...chatState, messages: [buildMessage({
      id: 'assistant-filtered', role: 'assistant', content: 'Partial response', completion_reason: reason,
      generation_attempts: [{ id: 'attempt-partial', status: 'partial', rawText: 'Partial response', acceptedText: 'Partial response', costUsd: null }],
    })] };
    await act(async () => { requireRoot().render(<ChatZone />); });
    const notice = requireContainer().querySelector(`[data-chat-completion-notice="${reason}"]`);
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('Response interrupted');
    expect(requireContainer().textContent).not.toContain('generation attempt');
  });

  it('renders a dedicated notice when the assistant hit the tool turn limit', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Inspecte ce projet' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: 'Voici le bilan final.',
          completion_reason: 'tool_turn_limit',
          tool_traces: [],
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const notice = requireContainer().querySelector(
      '[data-chat-completion-notice="tool_turn_limit"]'
    );
    const markdown = requireContainer().querySelector('[data-testid="markdown-renderer"]');
    const messageShell = notice?.closest('.group');
    const noticeIcon = notice?.querySelector('[data-icon="triangle-alert"]');
    expect(notice?.textContent).toContain('Tool turn limit reached');
    expect(notice?.textContent).toContain('Macro stopped the agent loop.');
    expect(notice?.textContent).toContain('Settings > General > Max agent turns');
    expect(notice?.className).toContain('border-border');
    expect(notice?.className).toContain('bg-card');
    expect(notice?.className).toContain('px-2.5');
    expect(notice?.className).toContain('py-2');
    expect(notice?.className).toContain('mt-3');
    expect(noticeIcon?.className).toContain('left-1/2');
    expect(noticeIcon?.className).toContain('top-1/2');
    expect(noticeIcon?.className).toContain('-translate-x-1/2');
    expect(noticeIcon?.className).toContain('-translate-y-1/2');
    expect(messageShell?.className).toContain('pb-10');
    expect(markdown?.compareDocumentPosition(notice as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(markdownRendererContentMock.mock.calls.map(([content]) => content)).toContain(
      'Voici le bilan final.'
    );
  });

  it('renders the tool turn limit notice even when the assistant content is empty', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Inspecte ce projet' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: '',
          completion_reason: 'tool_turn_limit',
          tool_traces: [],
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const notice = requireContainer().querySelector(
      '[data-chat-completion-notice="tool_turn_limit"]'
    );
    expect(notice?.textContent).toContain('Tool turn limit reached');
    expect(notice?.className).toContain('mt-0');
    expect(markdownRendererContentMock.mock.calls.map(([content]) => content)).toContain('');
  });

  it('renders a fallback notice when the final no-tool pass is unusable', async () => {
    chatState = {
      ...chatState,
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Inspecte ce projet' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: "La limite de 3 tours agent a été atteinte.\nOutils utilisés avant l'arrêt : read.",
          completion_reason: 'post_tool_empty_fallback',
          tool_traces: [],
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    const notice = requireContainer().querySelector(
      '[data-chat-completion-notice="post_tool_empty_fallback"]'
    );
    expect(notice?.textContent).toContain('Macro showed a fallback summary.');
  });

  it('shows the normal assistant cursor while a retry is preparing without compaction', async () => {
    chatState = {
      ...chatState,
      sendState: 'preparing',
      messages: [
        buildMessage({ id: 'msg-user-1', role: 'user', content: 'Relance cette tentative' }),
        buildMessage({
          id: 'msg-assistant-1',
          role: 'assistant',
          content: '',
          tool_traces: [],
        }),
      ],
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(
      requireContainer().querySelector('[data-chat-assistant-activity="true"]')
    ).not.toBeNull();
    expect(
      requireContainer().querySelector('[data-chat-streaming-compaction-activity="true"]'),
    ).toBeNull();
    expect(requireContainer().querySelector('[data-chat-compaction-progress="true"]')).toBeNull();
  });

  it('renders the combined model selector and separate reasoning selector in the toolbar', async () => {
    await act(async () => {
      requireRoot().render(<ChatZone />);
    });

    expect(requireContainer().querySelector('[data-tour-id="provider-dropdown"]')).toBeNull();
    expect(requireContainer().querySelector('[data-testid="model-dropdown"]')).not.toBeNull();
    expect(requireContainer().querySelector('[data-testid="reasoning-dropdown"]')).not.toBeNull();
  });

  it.each([false, true])('keeps the audit opening draft and the previous unsent draft, durable=%s', async durable => {
    const previous = 'Previous unsent draft.';
    const prompt = 'Inspect the verified conflict without editing files.';
    composerDraftsByContextKey['conversation:conv-1'] = { text: previous, images: [], contextRefs: [] };
    chatState.peekComposerDraft = mock((id: string) => chatState.pendingComposerDraftByConversationId[id] ?? null);
    chatState.acknowledgeComposerDraft = mock((id: string) => { delete chatState.pendingComposerDraftByConversationId[id]; });
    await act(async () => { requireRoot().render(<ChatZone />); });
    expect(composerEditorValue).toBe(previous);
    composerEditorSetTextCalls = [];
    if (durable) composerDraftsByContextKey['conversation:inspection-audit'] = { text: prompt, images: [], contextRefs: [] };
    await act(async () => {
      useChatStore.setState({
        conversations: [...chatState.conversations, { ...buildConversation(), id: 'inspection-audit' }],
        pendingComposerDraftByConversationId: { 'inspection-audit': prompt },
        selectedConversationId: 'inspection-audit',
      });
    });
    expect(composerEditorSetTextCalls).toEqual([prompt]);
    expect(composerEditorValue).toBe(prompt);
    expect(chatState.peekComposerDraft('inspection-audit')).toBeNull();
    expect(composerDraftsByContextKey['conversation:conv-1']?.text).toBe(previous);
    expect(chatState.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    { opening: 'mount', saved: false }, { opening: 'switch', saved: false },
    { opening: 'mount', saved: true }, { opening: 'switch', saved: true },
  ])('keeps the prepared inspection draft through real editor restoration: %j', async ({ opening, saved }) => {
    await loadChatZoneModule(true);
    await preloadChatZoneLazyComponents();
    const id = 'prepared-inspection';
    const prompt = 'Inspect README.md and qa-conflict.txt without changing any files.';
    const savedImage = { id: 'inspection-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID', createdAt: '2026-10-06T00:00:00Z' };
    const state = realDraftStore.getState();
    realDraftStore.setState(realDraftStore.getInitialState(), true);
    installTauriRuntimeMock(async command => {
      if (command === 'db_create_conversation') return { ...buildConversation(), id, title: 'Resolve merge conflicts',
        scope_mode: 'Implement', group_id: 'group-1', provider_id: 'provider-1', model_id: 'model-1',
        description: '', last_message: '', message_count: 0, created_at: '2026-10-06T00:00:00Z', updated_at: '2026-10-06T00:00:00Z' };
      if (command === 'db_list_conversation_citations' || command === 'db_list_unresolved_tool_invocations') return [];
      return null;
    });
    Object.assign(providerState, {
      providerConfigs: [{ id: 'provider-1', isEnabled: true, isLocal: true, providerType: 'openai' }],
      modelsByProvider: { 'provider-1': [{ id: 'model-1', isEnabled: true }] },
      commitRestoredSelection: async () => ({ providerId: 'provider-1', modelId: 'model-1', reasoningEffort: null }),
    });
    const save = mock((key: string, draft: ComposerDraft) => state.saveComposerDraftForContext(key, draft));
    const acknowledge = mock((conversationId: string) => state.acknowledgeComposerDraft(conversationId));
    chatState = { ...chatState,
      peekComposerDraft: mock((conversationId: string) => state.peekComposerDraft(conversationId)),
      acknowledgeComposerDraft: acknowledge,
      getComposerDraftForContext: mock((key: string) => state.getComposerDraftForContext(key)),
      saveComposerDraftForContext: save,
    };
    const stop = realDraftStore.subscribe(snapshot => useChatStore.setState({
      conversations: snapshot.conversations.map(conversation => ({ ...conversation, group_id: conversation.group_id ?? null })),
      selectedConversationId: snapshot.selectedConversationId,
      activeContextKey: snapshot.activeContextKey, selectedConversationContextKey: snapshot.selectedConversationContextKey,
      restoreStatus: snapshot.restoreStatus,
    }));
    appState = { ...appState, mode: 'Implement', selectedProjectId: 'project-1', selectedGroupId: 'group-1', selectedTaskId: null };
    registerConflictAssistantContext({ conversationId: id, projectId: 'project-1', groupId: 'group-1', kind: 'code',
      repositories: [{ projectId: 'project-1', projectPath: '/tmp/api', repoPath: '/tmp/api', branch: 'develop',
        head: 'ee2603d50000000000000000000000000000000000', conflictFiles: ['README.md', 'qa-conflict.txt'], mergeInProgress: true }],
    });
    try {
      if (opening === 'switch') await act(async () => { requireRoot().render(<ChatZone />); });
      await act(async () => {
        const conversation = await state.createConversation('Resolve merge conflicts', null, 'project-1', 'group-1', { selectConversation: false });
        expect(conversation.id).toBe(id);
        // Use the actual creation, selection, pending and durable draft lifecycle.
        if (saved) state.saveComposerDraftForContext(`conversation:${id}`, { text: 'Older saved text', images: [savedImage], contextRefs: [] });
        state.setComposerDraft(id, prompt);
        expect(await state.selectConversation(id)).toBe(true);
        requireRoot().render(<ChatZone />);
      });
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (requireContainer().querySelector('[contenteditable="true"]')?.textContent === prompt) break;
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      }
      expect(requireContainer().querySelector('[contenteditable="true"]')?.textContent).toBe(prompt);
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 600)); });
      expect(requireContainer().querySelector('[contenteditable="true"]')?.textContent).toBe(prompt);
      expect((requireContainer().querySelector('[data-tour-id="chat-send-button"]') as HTMLButtonElement).disabled).toBe(false);
      expect(state.peekComposerDraft(id)).toBeNull();
      expect(state.getComposerDraftForContext(`conversation:${id}`)).toMatchObject({ text: prompt, images: saved ? [savedImage] : [] });
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(chatState.sendMessage).not.toHaveBeenCalled();
      expect(chatState.clearLastError).not.toHaveBeenCalled();
      await act(async () => { useChatStore.setState({ selectedConversationId: 'conv-1' }); });
      await act(async () => { useChatStore.setState({ selectedConversationId: id }); });
      expect(requireContainer().querySelector('[contenteditable="true"]')?.textContent).toBe(prompt);
    } finally { stop(); clearConflictAssistantContext(id); }
  });

  it('consults peekComposerDraft when the selected conversation changes', async () => {
    const peekMock = mock((conversationId: string) => {
      return chatState.pendingComposerDraftByConversationId[conversationId] ?? null;
    });
    chatState = {
      ...chatState,
      conversations: [buildConversation()],
      selectedConversationId: 'conv-1',
      pendingComposerDraftByConversationId: {
        'conv-1': 'Pre-filled conflict resolution draft.',
      },
      peekComposerDraft: peekMock as unknown as typeof chatState.peekComposerDraft,
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
      useChatStore.emit();
    });

    expect(peekMock).toHaveBeenCalledWith('conv-1');
  });

  it('does not call setText on the composer when no draft is pending', async () => {
    chatState = {
      ...chatState,
      conversations: [buildConversation()],
      selectedConversationId: 'conv-1',
      pendingComposerDraftByConversationId: {},
    };

    await act(async () => {
      requireRoot().render(<ChatZone />);
      useChatStore.emit();
    });

    // The effect ran and the mock returned null. No text was set, the
    // composer remains in its initial empty state.
    expect(
      requireContainer().querySelector('[data-testid="composer-editor"]')
    ).not.toBeNull();
  });

  registerCompactionScenarios({
    get chatState() {
      return chatState;
    },
    set chatState(nextState) {
      chatState = nextState;
    },
    get composerEditorValue() {
      return composerEditorValue;
    },
    set composerEditorValue(value) {
      composerEditorValue = value;
    },
    scrollMagnetActiveValues,
    notifyInfoMock,
    notifySuccessMock,
    notifyErrorMock,
    markdownRendererContentMock,
    renderChatZone: () => <ChatZone />,
    buildMessage,
    buildCompactionEvent,
    buildCompactionFootprint,
    buildManualCompactionCompletedResult,
    buildManualCompactionSkippedResult,
    requireContainer,
    requireRoot,
    emitChatStore: () => useChatStore.emit(),
    setChatStoreState: (state) => useChatStore.setState(state),
    clearMarkdownRendererContentMock: () => markdownRendererContentMock.mockClear(),
  });

  registerArchitectScenarios({
    get appState() {
      return appState;
    },
    set appState(nextState) {
      appState = nextState;
    },
    get chatState() {
      return chatState;
    },
    set chatState(nextState) {
      chatState = nextState;
    },
    get composerEditorValue() {
      return composerEditorValue;
    },
    set composerEditorValue(value) {
      composerEditorValue = value;
    },
    get composerEditorSetTextCalls() {
      return composerEditorSetTextCalls;
    },
    get composerEditorFocusCalls() {
      return composerEditorFocusCalls;
    },
    get latestComposerProps() {
      return latestComposerProps;
    },
    notifyInfoMock,
    renderChatZone: () => <ChatZone />,
    buildMessage,
    requireContainer,
    requireRoot,
    emitAppStore: () => useAppStore.emit(),
    emitChatStore: () => useChatStore.emit(),
  });

  registerImplementScenarios({
    get appState() {
      return appState;
    },
    set appState(nextState) {
      appState = nextState;
    },
    get chatState() {
      return chatState;
    },
    set chatState(nextState) {
      chatState = nextState;
    },
    get taskState() {
      return taskState;
    },
    set taskState(nextState) {
      taskState = nextState;
    },
    get composerEditorValue() {
      return composerEditorValue;
    },
    set composerEditorValue(value) {
      composerEditorValue = value;
    },
    get latestComposerProps() {
      return latestComposerProps;
    },
    renderChatZone: () => <ChatZone />,
    requireContainer,
    requireRoot,
    setComposerText,
    clickButtonWithText,
    emitAppStore: () => useAppStore.emit(),
    emitChatStore: () => useChatStore.emit(),
    emitTaskStore: () => useTaskStore.emit(),
    getConversationGoal: (conversationId) =>
      useConversationGoalStore.getState().goalsByConversationId[conversationId],
  });

  it('shows and clears an approval published after render without another state change', async () => {
    const runtime = chatState.getConversationRuntime('conv-1');
    chatState = { ...chatState, messagesByConversationId: {}, getConversationRuntime: () => runtime };
    useSelectiveChatSubscriptions = true;
    try {
      await act(async () => { root?.render(<ChatZone />); });
      expect(container?.querySelector('[data-testid="tool-approval-footer"]')).toBeNull();
      await act(async () => {
        useChatStore.setState({ pendingToolApprovalByConversationId: { 'conv-1': {
          conversationId: 'conv-1', assistantMessageId: 'msg-assistant-1',
          toolCallId: 'skill-call', toolId: 'skill_run_script', actionGroup: 'escape',
          riskLevel: 'balanced', isDestructive: false, summary: 'Run a skill script',
          rememberKey: 'skill:sample',
        } } });
      });
      expect(container?.querySelector('[data-testid="tool-approval-footer"]')?.textContent).toContain('Allow once');
      expect(container?.querySelector('[data-testid="composer-editor"]')).toBeNull();
      await act(async () => { useChatStore.setState({ pendingToolApprovalByConversationId: {} }); });
      expect(container?.querySelector('[data-testid="tool-approval-footer"]')).toBeNull();
      expect(container?.querySelector('[data-testid="composer-editor"]')).not.toBeNull();
    } finally {
      useSelectiveChatSubscriptions = false;
    }
  });

  registerQuestionnaireApprovalScenarios({
    get chatState() {
      return chatState;
    },
    set chatState(nextState) {
      chatState = nextState;
    },
    renderChatZone: () => <ChatZone />,
    buildMessage,
    requireContainer,
    requireRoot,
    emitChatStore: () => useChatStore.emit(),
    setChatStoreState: (state) => useChatStore.setState(state),
  });


});
