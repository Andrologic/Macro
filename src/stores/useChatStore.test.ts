import { activateComposerDraftWriter, drainComposerDraftWrites, readComposerDraftsFromStorage, saveComposerDraftsToStorage } from './chat/chatLocalSessionState';
import { reservePilotAction } from '../services/macroPilot/actionReservations';
import { createLifecycleScope } from '../services/lifecycleScope';
import { registerToolApprovalRecoveryScenarios } from './__tests__/toolApprovalRecovery.scenarios';
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type {
  ChatMessage,
  AppMode,
  Conversation,
  MCPServer,
  ProjectGroup,
  SkillManifest,
} from '../types';
import type { ScopedTurnConfiguration } from '../services/configurationClient';
import type { RepositoryInstructionLoadResultDto } from '../services/tauriIpc';
import { createDeferred } from '../test-utils/deferred';
import { allowChatToolInvocationJournal } from '../test-utils/chatToolInvocationJournal';
import { registerComposerDraftQueueScenarios } from './__tests__/composerDraftQueue.scenarios';
import { registerChatDirectionRecoveryScenarios } from './__tests__/chatDirectionRecovery.scenarios';
import { registerQueuedSubmissionRecoveryScenarios } from './__tests__/queuedSubmissionRecovery.scenarios';
import { registerArchitectLifecycleScenarios } from './__tests__/architectLifecycle.scenarios';
import { registerChatToolsAndSourcesScenarios } from './__tests__/chatToolsAndSources.scenarios';
import { registerCompactionAndDiagnosticsScenarios } from './__tests__/compactionAndDiagnostics.scenarios';
import { registerImplementSelectionScenarios } from './__tests__/implementSelection.scenarios';
import { registerQuestionnaireFlowScenarios } from './__tests__/questionnaireFlow.scenarios';
import { registerReplayAndEditingScenarios } from './__tests__/replayAndEditing.scenarios';
import { registerSendRuntimeAndDeletionScenarios } from './__tests__/sendRuntimeAndDeletion.scenarios';
import { registerConversationSelectionScenarios } from './__tests__/conversationSelection.scenarios';
import { registerPortableNormalizationScenarios } from './__tests__/portableNormalization.scenarios';
import { registerPortableHistoryProofScenarios } from './__tests__/portableHistoryProof.scenarios';
import { registerQuestionnaireNavigationScenarios } from './__tests__/questionnaireNavigation.scenarios';
const actualTauriIpc = await import('../services/tauriIpc');
const actualConfigurationClient = await import('../services/configurationClient');
let actualResolveProjectExecutionContext: typeof import('../services/projectExecutionContext').resolveProjectExecutionContext;
let useRealProjectExecutionContextForTest = false;

interface LocalStorageMock {
  clear: () => void;
  getItem: (key: string) => string | null;
  key: (index: number) => string | null;
  removeItem: (key: string) => void;
  setItem: (key: string, value: string) => void;
  readonly length: number;
}

const createLocalStorageMock = (): LocalStorageMock => {
  const store = new Map<string, string>();

  return {
    clear: () => store.clear(),
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    key: (index) => Array.from(store.keys())[index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
    get length() {
      return store.size;
    },
  };
};

const originalWindow = globalThis.window;
const originalLocalStorage = globalThis.localStorage;

const DEFAULT_PROVIDER_CONFIGS = [
  {
    id: 'provider-1',
    name: 'Local',
    providerType: 'openai',
    isEnabled: true,
    isLocal: true,
    hasStoredApiKey: false,
    apiKeyLoaded: true,
    apiKey: '',
  },
];
const COMPACTED_STATE_MARKER = '[COMPACTED CONVERSATION STATE]';

const DEFAULT_MODELS_BY_PROVIDER = {
  'provider-1': [{ id: 'model-1', name: 'Model 1', isEnabled: true }],
} as Record<string, Array<{ id: string; name: string; isEnabled: boolean }>>;

const projectGroups: ProjectGroup[] = [
  {
    id: 'group-1',
    name: 'Macro',
    isOpen: true,
    projects: [
      {
        id: 'project-1',
        name: 'Web',
        path: '/repos/web',
        mountName: 'web',
        created_at: '2026-03-19T00:00:00.000Z',
        status: 'active',
        gitSetupState: 'ready',
        directEdit: false,
        metadata: {
          description: '',
          tags: [],
          team_members: [],
          api_contracts: [],
          dependencies: [],
        },
      },
    ],
  },
];

const appState = {
  mode: 'Chat' as AppMode,
  activeThemeId: 'macro-dark',
  codeOverflowMode: 'wrap' as const,
  setMode: (mode: AppMode) => { useAppStoreMock.setState({ mode }); },
  setTheme: (_themeId: string) => undefined,
  switchProjectContext: mock(async (_projectId: string, _options?: unknown) => undefined),
};

const providerState = {
  initialProviderConfigStatus: 'ready' as 'pending' | 'ready' | 'error',
  providers: [{ id: 'provider-1', name: 'Test provider', status: 'online' as const }],
  providerConfigs: DEFAULT_PROVIDER_CONFIGS.map((provider) => ({ ...provider })),
  modelsByProvider: Object.fromEntries(
    Object.entries(DEFAULT_MODELS_BY_PROVIDER).map(([providerId, models]) => [
      providerId,
      models.map((model) => ({ ...model })),
    ]),
  ) as Record<string, Array<{ id: string; name: string; isEnabled: boolean }>>,
  selectedProviderId: 'provider-1' as string | null,
  selectedModelId: 'model-1' as string | null,
  selectedReasoningEffort: null as string | null,
  loadProviderModels: mock(async (providerId: string) => providerState.modelsByProvider[providerId] ?? []),
  scanModelsForProvider: mock(async (providerId: string) => providerState.modelsByProvider[providerId] ?? []),
  ensureSelectedModelContextMetadata: mock(async () => providerState.modelsByProvider[providerState.selectedProviderId ?? 'provider-1'] ?? []),
  recordProviderModelContextOverflowLimit: mock(async () => undefined),
  resolveProviderApiKey: mock(async () => undefined),
  getAvailableReasoningEfforts: () => ['low','high'],
  commitCachedSelection: mock((selection: {providerId:string;modelId:string;reasoningEffort:string|null}) => { providerState.selectedProviderId=selection.providerId;providerState.selectedModelId=selection.modelId;providerState.selectedReasoningEffort=selection.reasoningEffort;return true; }),
  selectedSupportsNativeToolCalling: () => false,
  markReasoningUnsupportedForModel: mock(() => undefined),
  markProviderReachable: mock(() => undefined),
  commitRestoredSelection: undefined as unknown as ReturnType<typeof mock>,
  selectModel: mock((modelId: string) => {
    const previousState = cloneProviderState();
    providerState.selectedModelId = modelId;
    emitProviderStoreUpdate(previousState);
  }),
  selectReasoningEffort: mock((effort: string | null) => {
    const previousState = cloneProviderState();
    providerState.selectedReasoningEffort = effort;
    emitProviderStoreUpdate(previousState);
  }),
  selectProvider: mock((providerId: string) => {
    const previousState = cloneProviderState();
    providerState.selectedProviderId = providerId;
    providerState.selectedModelId = null;
    providerState.selectedReasoningEffort = null;
    emitProviderStoreUpdate(previousState);
  }),
};

const setSelectedProviderModelContext = (
  contextWindowTokens = 8_000,
  outputLimitTokens = 1_200,
) => {
  providerState.modelsByProvider = {
    ...providerState.modelsByProvider,
    [providerState.selectedProviderId ?? 'provider-1']: [
      {
        id: providerState.selectedModelId ?? 'model-1',
        name: 'Small context model',
        isEnabled: true,
        contextWindowTokens,
        outputLimitTokens,
      } as never,
    ],
  };
};

const buildManualCompactionLoad = (label: string): string =>
  `${label}\n${'manual compaction retained project detail\n'.repeat(5_000)}`;

const ALL_INTERNAL_TOOL_IDS = [
  'skill_activate',
  'skill_read_resource',
  'skill_run_script',
  'mark_source_passage',
  'read_sources',
  'edit_source_passage',
  'read_file',
  'web_fetch',
  'question',
  'list',
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'git_status',
  'git_log',
  'git_branch_list',
  'git_diff',
  'git_get_tree',
  'git_add',
  'git_commit',
  'git_checkout',
  'git_merge',
  'git_reset',
  'git_stash',
  'terminal_create_session',
  'terminal_run',
  'terminal_read',
  'terminal_kill',
  'task_todo_get',
  'task_todo_update',
  'strategy_generate',
  'agsdl_get',
  'agsdl_update',
  'plan_create',
  'plan_list',
  'plan_get',
  'plan_update',
  'plan_delete',
  'plan_restore',
  'plan_set_active',
  'strategy_get',
  'strategy_update',
  'strategy_delete',
] as const;

const toolsStoreState = {
  selectedTools: [] as string[],
  setSelectedTools: () => undefined,
  internalTools: Object.fromEntries(
    ALL_INTERNAL_TOOL_IDS.map((toolId) => [toolId, { id: toolId }])
  ) as Record<string, { id: string }>,
  lastError: null as string | null,
  isToolEnabled: (_toolId: string) => true,
  isChatToolEnabled: (_toolId: string) => true,
  getEnabledChatToolIds: () => [
    'skill_activate',
    'skill_read_resource',
    'skill_run_script',
    'read_file',
    'web_fetch',
    'question',
  ],
  getEnabledMCPToolIds: () => [] as string[],
  getEnabledMCPTools: () => [] as Array<{
    id: string;
    serverId: string;
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
  }>,
  getMCPToolById: (_toolId: string) => null,
  callMCPTool: mock(async (_toolId: string, _args: Record<string, unknown>) => 'mcp-result'),
  loadSettings: mock(async () => undefined),
};

type TestCitation = {
  id: string;
  type: 'web' | 'file' | 'document' | 'source_passage';
  scope: 'context' | 'source';
  source: string;
  title: string;
  snippet?: string;
  content?: string;
  messageId: string;
  conversationId: string;
  timestamp: string;
  url?: string;
  path?: string;
  language?: string;
  sizeBytes?: number;
  kind?: 'interesting' | 'used';
  reason?: string;
};

let citationCounter = 0;
let citationRecords: TestCitation[] = [];
let citationPersistenceError: Error | null = null;

const createCitationId = () => `cite-test-${++citationCounter}`;

const ensureCitationContentLoadedMock = mock(async (id: string) =>
  citationRecords.find((citation) => citation.id === id) ?? null
);

const sortSourceCitations = (citations: TestCitation[]) =>
  [...citations].sort(
    (left, right) =>
      new Date(right.timestamp).getTime() - new Date(left.timestamp).getTime(),
  );

const providerStoreSubscribers = new Set<
  (
    nextState: typeof providerState,
    previousState: typeof providerState,
  ) => void
>();

const cloneProviderState = () => ({
  ...providerState,
  providerConfigs: providerState.providerConfigs.map((provider) => ({ ...provider })),
  modelsByProvider: Object.fromEntries(
    Object.entries(providerState.modelsByProvider).map(([providerId, models]) => [
      providerId,
      models.map((model) => ({ ...model })),
    ]),
  ),
});

const createCommitRestoredSelectionMock = () =>
  mock(
    async (
      selection: {
        providerId: string;
        modelId?: string | null;
        reasoningEffort?: string | null;
      },
      options?: { isActive?: () => boolean }
    ) => {
      if (options?.isActive && !options.isActive()) {
        return null;
      }

      const models = providerState.modelsByProvider[selection.providerId] ?? [];
      const resolvedModelId =
        selection.modelId && models.some((model) => model.id === selection.modelId && model.isEnabled !== false)
          ? selection.modelId
          : models.find((model) => model.isEnabled !== false)?.id ?? null;
      if (!resolvedModelId) {
        return null;
      }

      const previousState = cloneProviderState();
      providerState.selectedProviderId = selection.providerId;
      providerState.selectedModelId = resolvedModelId;
      providerState.selectedReasoningEffort = selection.reasoningEffort ?? null;
      emitProviderStoreUpdate(previousState);

      return {
        providerId: selection.providerId,
        modelId: resolvedModelId,
        reasoningEffort: selection.reasoningEffort ?? null,
      };
    }
  );

providerState.commitRestoredSelection = createCommitRestoredSelectionMock();

const emitProviderStoreUpdate = (previousState: typeof providerState) => {
  const nextState = cloneProviderState();
  providerStoreSubscribers.forEach((listener) => listener(nextState, previousState));
};

const useProviderStoreMock = {
  getState: () => providerState,
  setState: (patch: Partial<typeof providerState>) => {
    const previousState = cloneProviderState();
    Object.assign(providerState, patch);
    emitProviderStoreUpdate(previousState);
  },
  subscribe: (
    listener: (
      nextState: typeof providerState,
      previousState: typeof providerState,
    ) => void,
  ) => {
    providerStoreSubscribers.add(listener);
    return () => {
      providerStoreSubscribers.delete(listener);
    };
  },
};

const appStoreSubscribers = new Set<
  (
    nextState: typeof appState,
    previousState: typeof appState,
  ) => void
>();

const cloneAppState = () => ({
  ...appState,
});

const emitAppStoreUpdate = (previousState: typeof appState) => {
  const nextState = cloneAppState();
  appStoreSubscribers.forEach((listener) => listener(nextState, previousState));
};
let tauriAvailable = false;
let scopedTurnConfigurationForTest: ScopedTurnConfiguration | null = null;
let gitBranchesByRepo: Record<string, { local: Array<{ name: string; is_head: boolean; commit: string }>; remote: Array<{ name: string; is_head: boolean; commit: string }>; current: string | null }> = {};
type ChatSnapshotConversationRecord = {
  id: string;
  title: string;
  description: string | null;
  scope_mode: AppMode;
  task_id: string | null;
  group_id: string | null;
  project_id: string | null;
  provider_id?: string | null;
  model_id?: string | null;
  reasoning_effort?: string | null;
  last_message: string | null;
  message_count: number;
  updated_at: string;
};
let chatSnapshotConversations: ChatSnapshotConversationRecord[] = [];
let chatSnapshotMessages: Array<{
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
  tool_traces_json?: string | null;
  completion_reason?: ChatMessage["completion_reason"];
  turn_id?: string | null;
}> = [];
type SendChatNonStreaming = typeof import('../services/streamingChat').sendChatNonStreaming;

const defaultSendChatNonStreamingImpl: SendChatNonStreaming = async () =>
  JSON.stringify({
    title: 'Checkout refresh',
    description: 'Refresh checkout state and cart recovery.',
  });
let sendChatNonStreamingImpl: SendChatNonStreaming = defaultSendChatNonStreamingImpl;
const sendChatNonStreamingOnceImpls: SendChatNonStreaming[] = [];
const resetSendChatNonStreamingImplementation = () => {
  sendChatNonStreamingImpl = defaultSendChatNonStreamingImpl;
  sendChatNonStreamingOnceImpls.length = 0;
};
const setSendChatNonStreamingImplementation = (
  implementation: SendChatNonStreaming,
) => {
  sendChatNonStreamingImpl = implementation;
};
const queueSendChatNonStreamingImplementation = (
  implementation: SendChatNonStreaming,
) => {
  sendChatNonStreamingOnceImpls.push(implementation);
};
const sendChatNonStreamingMock = mock((async (
  ...args: Parameters<SendChatNonStreaming>
) => {
  const implementation =
    sendChatNonStreamingOnceImpls.shift() ?? sendChatNonStreamingImpl;
  return implementation(...args);
}) as SendChatNonStreaming);
let responseRecoveryError: string | undefined;
let composerIntentGate: (() => Promise<void>) | undefined;
const composerAdmissions: Array<{ conversationId: string; mutation: string }> = [];
const retireComposerBrowserMock = mock(async () => {});
const admissionInspections: import('../services/ipc/chatAdmission').ChatBrowserInspection[] = [];
let syntheticToolCallId = 0;
const streamChatMock = mock(async (options: {
  onToolCall?: (name: string, args: Record<string, unknown>, id?: string) => Promise<unknown>;
}) => {
  if (options.onToolCall) {
    const onToolCall = options.onToolCall;
    options.onToolCall = (name, args, id) =>
      onToolCall(name, args, id ?? `store-test-tool-call-${++syntheticToolCallId}`);
  }
  return { usage: null };
});
const executeWorkspaceToolMock = mock(async () => undefined);
const estimateChatCompletionSerializedPayloadTokensMock = mock(
  (params: { messages: unknown[] }) =>
    Math.max(
      1,
      Math.ceil(
        JSON.stringify(params.messages, (_key, value) =>
          typeof value === 'string' && value.startsWith('data:image/')
            ? '[image attachment]'
            : value
        ).length / 4
      )
    )
);
const fetchWebPageMock = mock(async (_url: string, _signal?: AbortSignal) => ({
  url: 'https://example.com/page',
  title: 'Fetched Page',
  snippet: 'Fetched snippet.',
  content: 'Fetched full page content.',
}));
const fsReadFileWithOptionsMock = mock(async (_params: {
  path: string;
  allowOutsideWorkspace?: boolean;
  workspacePath?: string | null;
}) => ({
  content: 'Workspace file body from disk.',
  language: 'typescript',
  is_binary: false,
  size: 30,
  encoding: 'utf-8',
}));
const repositoryInstructionsLoadMock = mock(async (_params: {
  projects: Array<{
    projectId: string;
    projectName: string;
    rootPath: string;
    scopePath?: string | null;
  }>;
  maxFiles?: number;
  maxTotalBytes?: number;
}): Promise<RepositoryInstructionLoadResultDto> => ({
  sources: [],
  issues: [],
  totalBytes: 0,
  fileLimit: 16,
  byteLimit: 64 * 1024,
}));
const fsExistsMock = mock(async () => true);
const fsWriteFileMock = mock(async (params: { path: string; content: string }) => ({
  path: params.path,
  bytes_written: new TextEncoder().encode(params.content).length,
  created: false,
  revision: 'written-revision',
}));
const fsDeleteMock = mock(async () => undefined);
const getToolModePolicyMock = mock(async (mode: AppMode) => {
  if (mode === 'Chat') {
    return {
      allowed_tool_ids: [
        'question',
        'skill_activate',
        'skill_read_resource',
        'skill_run_script',
        'mark_source_passage',
        'read_sources',
        'edit_source_passage',
        'read_file',
        'web_fetch',
        'terminal_create_session',
        'terminal_run',
        'terminal_read',
        'terminal_kill',
      ],
      enforce_macro_only_writes: false,
    };
  }

  if (mode === 'Architect') {
    return {
      allowed_tool_ids: [
        'skill_activate',
        'skill_read_resource',
        'skill_run_script',
        'mark_source_passage',
        'read_sources',
        'edit_source_passage',
        'question',
        'read_file',
        'web_fetch',
        'list',
        'read',
        'glob',
        'grep',
        'write',
        'edit',
        'apply_patch',
        'git_status',
        'git_log',
        'git_branch_list',
        'git_diff',
        'git_get_tree',
        'agsdl_get',
        'agsdl_update',
        'plan_list',
        'plan_get',
        'plan_update',
      ],
      enforce_macro_only_writes: true,
    };
  }

  return {
    allowed_tool_ids: [
      'skill_activate',
      'skill_read_resource',
      'skill_run_script',
      'mark_source_passage',
      'read_sources',
      'edit_source_passage',
      'question',
      'read_file',
      'web_fetch',
      'list',
      'read',
      'glob',
      'grep',
      'write',
      'edit',
      'apply_patch',
      'git_status',
      'git_log',
      'git_branch_list',
      'git_diff',
      'git_get_tree',
      'git_add',
      'git_commit',
      'git_checkout',
      'git_merge',
      'git_reset',
      'git_stash',
      'terminal_create_session',
      'terminal_run',
      'terminal_read',
      'terminal_kill',
    ],
    enforce_macro_only_writes: false,
  };
});

const syncMacroMetadataAfterStreamMock = mock(async (_params: unknown) => undefined);
const getChatSnapshotMock = mock(async () => ({
  conversations: chatSnapshotConversations,
  messages: chatSnapshotMessages,
}));
const getChatBootstrapSnapshotMock = mock(async (params?: {
  preloadConversationIds?: string[];
}): Promise<{
  conversations: typeof chatSnapshotConversations;
  replay_recovery_ids?: string[];
  messages_by_conversation_id: Record<string, typeof chatSnapshotMessages>;
}> => {
  const preloadConversationIds = new Set(params?.preloadConversationIds ?? []);
  const preloadedMessages = chatSnapshotMessages.filter((message) =>
    preloadConversationIds.has(message.conversation_id)
  );
  return {
    conversations: chatSnapshotConversations,
    replay_recovery_ids: chatSnapshotConversations
      .filter(c => appSettingValues.has(`conversationReplayRecovery:${c.id}`))
      .map(c => c.id),
    messages_by_conversation_id: preloadedMessages.reduce(
      (grouped, message) => {
        grouped[message.conversation_id] = [
          ...(grouped[message.conversation_id] ?? []),
          message,
        ];
        return grouped;
      },
      {} as Record<string, typeof chatSnapshotMessages>
    ),
  };
});
// The native state API returns a complete JSON snapshot only after a successful
// write. Keep this double separate from SQLite app settings and from preferences'
// browser-only cache so a missing or rejected IPC cannot silently succeed.
let nativePreferenceValues: Record<string, unknown> = {};
const nativePreferenceSnapshot = (): import('../services/tauriIpc').StateSnapshotDto => ({
  schemaVersion: 1,
  values: structuredClone(nativePreferenceValues),
});
const stateGetSnapshotMock = mock(async () => nativePreferenceSnapshot());
const stateSetValueMock = mock(async (key: string, value: unknown) => {
  nativePreferenceValues[key] = structuredClone(value);
  return nativePreferenceSnapshot();
});
const stateClearMock = mock(async () => {
  nativePreferenceValues = {};
  return nativePreferenceSnapshot();
});

const appSettingValues = new Map<string, string>();
const dbGetAppSettingMock = mock(async (key: string) => {
  const valueJson = appSettingValues.get(key);
  return valueJson === undefined
    ? null
    : { key, value_json: valueJson, updated_at: '2026-08-12T00:00:00.000Z' };
});
const dbSetAppSettingMock = mock(async ({ key, valueJson }: {
  key: string;
  valueJson: string;
}) => {
  appSettingValues.set(key, valueJson);
});
const dbCompareAndSwapAppSettingMock = mock(async ({ key, expectedValueJson, valueJson }: {
  key: string;
  expectedValueJson: string | null;
  valueJson: string;
}) => {
  if ((appSettingValues.get(key) ?? null) !== expectedValueJson) return { applied: false };
  appSettingValues.set(key, valueJson);
  return { applied: true };
});
const dbDeleteAppSettingMock = mock(async (key: string) =>
  appSettingValues.delete(key)
);
const dbPilotImageMessageIdsMock = mock(async (_conversationId: string): Promise<string[]> => []);
const dbPilotMessageImagesMock = mock(async (_messageId: string): Promise<Array<{
  attachmentId: string; fileName: string; mimeType: string; readyDataURL: string;
}>> => []);
const listMessagesMock = mock(async (conversationId: string) =>
  chatSnapshotMessages.filter((message) => message.conversation_id === conversationId)
);
const getConversationMock = mock(async (id: string) =>
  chatSnapshotConversations.find((conversation) => conversation.id === id) ?? null
);
const getConversationSourceSnapshotMock = mock(async (targetId: string, sourceId: string) => {
  const target = chatSnapshotConversations.find((conversation) => conversation.id === targetId);
  const source = chatSnapshotConversations.find((conversation) => conversation.id === sourceId);
  if (!target || !source || target.project_id !== source.project_id) return null;
  return {
    target_project_id: target.project_id,
    conversation: source,
    messages: chatSnapshotMessages.filter((message) => message.conversation_id === sourceId),
  };
});
const updateConversationDetailsMock = mock(async () => undefined);
const renameConversationMock = mock(async (_id: string, _title: string) => undefined);
const dbGetConversationCompactionStateMock = mock(async () => null);
const dbUpsertConversationCompactionStateMock = mock(async () => undefined);
const toolboxStateByConversationId = new Map<
  string,
  {
    conversation_id: string;
    composer_context_refs_json: string;
    created_at: string;
    updated_at: string;
  }
>();
const getConversationToolboxStateMock = mock(async (conversationId: string) =>
  toolboxStateByConversationId.get(conversationId) ?? null
);
const upsertConversationToolboxStateMock = mock(async (input: {
  conversation_id: string;
  composer_context_refs_json: string;
  timestamp?: string | null;
}) => {
  const previous = toolboxStateByConversationId.get(input.conversation_id);
  const timestamp = input.timestamp ?? '2026-03-19T00:00:00.000Z';
  const record = {
    conversation_id: input.conversation_id,
    composer_context_refs_json: input.composer_context_refs_json,
    created_at: previous?.created_at ?? timestamp,
    updated_at: timestamp,
  };
  toolboxStateByConversationId.set(input.conversation_id, record);
  return record;
});
const deleteConversationToolboxStateMock = mock(async (conversationId: string) => {
  toolboxStateByConversationId.delete(conversationId);
});
const createDbConversationCompactionState = (
  overrides: Record<string, unknown> = {},
) => ({
  conversation_id: 'chat-conv',
  up_to_message_id: 'a1',
  summary_text: 'Previous persisted compacted summary.',
  tool_digest_json: '[]',
  used_source_passage_ids_json: '[]',
  interesting_source_passage_ids_json: '[]',
  estimated_tokens_before: 4200,
  estimated_tokens_after: 900,
  fingerprint: 'fp',
  version: 1,
  pruned_tool_context_message_ids_json: '["a1"]',
  reserved_tokens: 1200,
  footprint_before_json: null,
  footprint_after_json: JSON.stringify({
    totalEstimatedTokens: 900,
    messageTokens: 700,
    hiddenContextTokens: 0,
    systemTokens: 120,
    toolSchemaTokens: 80,
    imagePlaceholderTokens: 0,
    citationTokens: 0,
    modelContextWindowTokens: 8000,
    reservedTokens: 1200,
    usableContextTokens: 6800,
    threshold: 'none',
    reason: 'below_threshold',
    totalContextRatio: 0.11,
    usableContextRatio: 0.13,
    hiddenContextRatio: 0,
    hardStopRatio: 0.98,
    isHardStop: false,
    toolTurnCount: 0,
  }),
  degraded_reason: null,
  compaction_kind: 'manual',
  compaction_pass: 'ultra',
  summary_format_version: 3,
  summary_source: 'model',
  created_at: '2026-04-14T10:00:00.000Z',
  updated_at: '2026-04-14T10:05:00.000Z',
  ...overrides,
});
const updateConversationAISelectionMock = mock(async () => undefined);
let dbConversationCounter = 0;
let dbMessageCounter = 0;
const createConversationMock = mock(async (params?: {
  title?: string;
  scopeMode?: AppMode;
  taskId?: string | null;
  groupId?: string | null;
  projectId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  reasoningEffort?: string | null;
}) => ({
  id: `db-conversation-${++dbConversationCounter}`,
  title: params?.title ?? 'New Conversation',
  description: '',
  scope_mode: params?.scopeMode ?? 'Chat',
  task_id: params?.taskId ?? null,
  group_id: params?.groupId ?? null,
  project_id: params?.projectId ?? null,
  provider_id: params?.providerId ?? null,
  model_id: params?.modelId ?? null,
  reasoning_effort: params?.reasoningEffort ?? null,
  created_at: '2026-03-19T00:00:00.000Z',
  last_message: '',
  message_count: 0,
  updated_at: '2026-03-19T00:00:00.000Z',
  is_pinned: false,
}));
const createMessageMock = mock(
  async (
    conversationId: string,
    role: 'user' | 'assistant',
	    content: string,
	    options?: {
	      id?: string;
	      turnId?: string | null;
	      toolTraces?: unknown[];
	      hiddenContext?: string;
	      providerInputItems?: unknown[];
	      providerTurnState?: unknown;
	      contextRefs?: unknown[];
	    }
	  ) => ({
	    id: options?.id ?? `db-message-${++dbMessageCounter}`,
	    conversation_id: conversationId,
	    turn_id: options?.turnId ?? null,
	    role,
	    content,
	    created_at: '2026-03-19T00:00:00.000Z',
	    tool_traces_json: options?.toolTraces ? JSON.stringify(options.toolTraces) : null,
	    hidden_context: options?.hiddenContext ?? null,
	    provider_input_items_json: options?.providerInputItems
	      ? JSON.stringify(options.providerInputItems)
	      : null,
	    provider_turn_state_json: options?.providerTurnState
	      ? JSON.stringify(options.providerTurnState)
	      : null,
	    context_refs_json: options?.contextRefs
	      ? JSON.stringify(options.contextRefs)
	      : null,
	  })
	);
const conversationMetadataMock = mock(async () => chatSnapshotConversations.map(c => ({ conversation_id: c.id, revision: 1,
  archived: Array.isArray(nativePreferenceValues.chatArchivedConversationIds) && nativePreferenceValues.chatArchivedConversationIds.includes(c.id),
  response_revision: 0, read_revision: 0, pending_tool: false, question_message_id: null })));
const deleteConversationMock = mock(async (_conversationId: string) => undefined);
const deleteConversationsMock = mock(async (_conversationIds: string[]) => undefined);
const updateConversationScopeMock = mock(async () => undefined);
const updateMessageMock = mock(
  async (
    _id?: string,
    _content?: string,
    _options?: {
      turnId?: string | null;
      tokenCount?: number;
      completionReason?: ChatMessage["completion_reason"];
      generationAttempts?: ChatMessage["generation_attempts"];
      toolTraces?: unknown[];
	          hiddenContext?: string;
	          providerInputItems?: unknown[];
	          providerTurnState?: unknown;
	          contextRefs?: unknown[];
	        }
  ) => undefined
);
const deleteMessagesAfterMock = mock(async () => undefined);
const deleteConversationTurnMock = mock(async (_conversationId: string, _turnId: string): Promise<void> => {});
const dbTrimConversationReplayMock = mock(async () => undefined);
const chatAdmissionBeginMock = mock<typeof actualTauriIpc.chatAdmissionBegin>(
  async (runtime, conversationId, turnId, attemptId) => {
    if (!conversationId || !turnId || !attemptId) throw new Error('Missing admission identity in store fixture');
    return { kind: 'globalChat' as const, context: { handle: crypto.randomUUID(), runtime } };
  },
);
const dbPrepareConversationReplayMock = mock(async (_params: Parameters<typeof actualTauriIpc.dbPrepareConversationReplay>[0]): Promise<void> => {});
const dbRestoreConversationReplayMock = mock(async () => true);
const dbCompleteConversationReplayMock = mock(async () => undefined);
const dbMarkConversationReplayLaunchedMock = mock(async () => undefined);
const dbFinalizeConversationReplayMock = mock(async () => undefined);
const importMessagesMock = mock(
  async (
    conversationId: string,
    messages: Array<{ id: string; role: 'user' | 'assistant'; content: string; created_at: string }>
  ) =>
    messages.map((message) => ({
      ...message,
      conversation_id: conversationId,
    }))
);
const createTerminalSessionFromChatDto = (params: {
  sessionId: string;
  projectId?: string | null;
  cwd?: string | null;
}) => ({
  id: params.sessionId,
  project_id: params.projectId ?? null,
  project_name:
    params.projectId == null ? null : params.projectId === 'project-2' ? 'API' : 'Web',
  mount_name:
    params.projectId == null ? null : params.projectId === 'project-2' ? 'api' : 'web',
  workspace_path:
    params.projectId == null
      ? null
      : params.projectId === 'project-2'
        ? 'C:/repos/api'
        : 'C:/repos/web',
  cwd:
    params.cwd ??
    (params.projectId == null
      ? 'C:/Users/test'
      : params.projectId === 'project-2'
      ? 'C:/repos/api/.macro/worktrees/task-1'
      : 'C:/repos/web/.macro/worktrees/task-1'),
  status: 'idle',
  last_command: null,
  output: '',
  exit_code: null,
  timed_out: false,
  updated_at: '2026-03-26T10:00:00.000Z',
});
const terminalSessionsFromChat = new Map<
  string,
  ReturnType<typeof createTerminalSessionFromChatDto>
>();
const terminalCreateSessionFromChatMock = mock(
  async ({
    projectId,
    cwd,
  }: {
    projectId?: string | null;
    cwd?: string | null;
  }) => {
    const session = createTerminalSessionFromChatDto({
      sessionId: projectId ? `session-${projectId}` : 'session-general',
      projectId,
      cwd,
    });
    terminalSessionsFromChat.set(session.id, session);
    return session;
  }
);
const terminalReadSessionFromChatMock = mock(async (sessionId: string) => {
  const session =
    terminalSessionsFromChat.get(sessionId) ??
    createTerminalSessionFromChatDto({ sessionId, projectId: 'project-1' });
  terminalSessionsFromChat.set(sessionId, session);
  return session;
});
const terminalKillSessionFromChatMock = mock(
  async (sessionId: string, _executionId?: string | null) => {
    const session = terminalSessionsFromChat.get(sessionId);
    if (!session) {
      throw new Error(`Unknown terminal session ${sessionId}`);
    }
    return { ...session, status: 'killed' };
  }
);
const terminalRunCommandFromChatMock = mock(
  async ({
    sessionId,
    command,
    timeoutMs,
  }: {
    sessionId: string;
    command: string;
    timeoutMs?: number | null;
    executionId?: string | null;
  }) => ({
    id: sessionId,
    command,
    timeout_ms: timeoutMs ?? null,
    status: 'completed',
    output: '',
    exit_code: 0 as number | null,
    timed_out: false,
    updated_at: '2026-03-26T10:00:00.000Z',
  })
);

let importCounter = 0;

const createMockStoreHook = <TState extends object>(
  getSnapshot: () => TState,
  setSnapshot?: (
    patch: Partial<TState> | ((snapshot: TState) => Partial<TState>)
  ) => void
) => {
  const storeHook = (<TSelected = TState>(
    selector?: (snapshot: TState) => TSelected
  ) => (selector ? selector(getSnapshot()) : (getSnapshot() as unknown as TSelected))) as ((
    selector?: <TSelected>(snapshot: TState) => TSelected
  ) => TState) & {
    getState: () => TState;
    setState: (
      patch: Partial<TState> | ((snapshot: TState) => Partial<TState>)
    ) => void;
    subscribe: (listener?: (...args: unknown[]) => void) => () => void;
  };

  storeHook.getState = getSnapshot;
  storeHook.setState =
    setSnapshot ??
    (() => {
      return undefined;
    });
  storeHook.subscribe = () => () => undefined;

  return storeHook;
};

const useAppStoreMock = createMockStoreHook(
  () => appState,
  (patch) => {
    const previousState = cloneAppState();
    Object.assign(appState, typeof patch === 'function' ? patch(appState) : patch);
    emitAppStoreUpdate(previousState);
  }
);

appState.setTheme = (themeId: string) => {
  useAppStoreMock.setState({ activeThemeId: themeId });
};

useAppStoreMock.subscribe = (
  listener?: (
    nextState: typeof appState,
    previousState: typeof appState,
  ) => void
) => {
  if (!listener) {
    return () => undefined;
  }

  appStoreSubscribers.add(listener);
  return () => appStoreSubscribers.delete(listener);
};

const registerUseChatStoreMocks = async () => {
  mock.restore();

  // The store scenarios exercise tool policy and execution. Dispatch and
  // SQLite reservation failures have focused tests in chatToolDispatch.test.ts.
  mock.module('../services/chatToolInvocationJournal', () => ({
    chatToolInvocationJournal: allowChatToolInvocationJournal,
  }));

  // Scoped configuration has focused tests of its own. Keep this broad chat
  // suite on its existing preference harness so native-only tests do not need
  // to emulate the complete configuration IPC surface.
  mock.module('../services/configurationClient', () => ({
    ...actualConfigurationClient,
    isConfigurationClientAvailable: () => false,
    loadScopedTurnConfiguration: async () => scopedTurnConfigurationForTest,
  }));
  const actualPreferences = await import(
    `../services/preferences.ts?chat-store-preferences-test=${importCounter + 1}`
  );

  mock.module('./useProviderStore', () => ({
    useProviderStore: useProviderStoreMock,
    providerHasCredentials: (provider: {
      isEnabled?: boolean;
      isLocal?: boolean;
      apiKey?: string;
      hasStoredApiKey?: boolean;
      providerType?: string;
      authStatus?: string;
    }) =>
      !!provider.isEnabled &&
      (!!provider.isLocal ||
        !!provider.apiKey ||
        !!provider.hasStoredApiKey ||
        provider.authStatus === 'connected' ||
        provider.authStatus === 'authenticated'),
  }));

  mock.module('./useCitationsStore', () => ({
    useCitationsStore: {
      setState: (next: { citations?: TestCitation[] }) => {
        if (next.citations) citationRecords = next.citations;
      },
      getState: () => ({
        clearCitations: () => {
          citationRecords = [];
        },
        citations: citationRecords,
        hydrateConversationCitations: async () => undefined,
        ensureCitationContentLoaded: ensureCitationContentLoadedMock,
        ensureConversationCitationContentsLoaded: async (
          conversationId: string,
          filter?: (citation: TestCitation) => boolean,
        ) =>
          citationRecords.filter(
            (citation) =>
              citation.conversationId === conversationId &&
              (!filter || filter(citation)),
          ),
        addCitation: (citation: Omit<TestCitation, 'id' | 'timestamp'>) => {
          const id = createCitationId();
          citationRecords.push({
            ...citation,
            id,
            timestamp: new Date().toISOString(),
          });
          return id;
        },
        addCitationAndPersist: async (
          citation: Omit<TestCitation, 'id' | 'timestamp'>,
        ) => {
          if (citationPersistenceError) throw citationPersistenceError;
          const id = createCitationId();
          citationRecords.push({
            ...citation,
            id,
            timestamp: new Date().toISOString(),
          });
          return id;
        },
        addSourcePassage: (payload: {
          conversationId: string;
          messageId: string;
          title: string;
          passage: string;
          source?: string;
          url?: string;
          kind?: 'interesting' | 'used';
          reason?: string;
        }) => {
          const id = createCitationId();
          citationRecords.push({
            id,
            type: 'source_passage',
            scope: 'source',
            source: payload.source || payload.url || payload.title,
            title: payload.title.trim(),
            snippet: payload.passage.trim(),
            content: payload.passage.trim(),
            messageId: payload.messageId,
            conversationId: payload.conversationId,
            timestamp: new Date().toISOString(),
            url: payload.url,
            kind: payload.kind || 'used',
            reason: payload.reason,
          });
          return id;
        },
        updateSourcePassage: (payload: {
          conversationId: string;
          citationId: string;
          title?: string;
          passage?: string;
          source?: string;
          url?: string;
          kind?: 'interesting' | 'used';
          reason?: string | null;
        }) => {
          const citation = citationRecords.find(
            (candidate) =>
              candidate.id === payload.citationId &&
              candidate.conversationId === payload.conversationId &&
              candidate.scope === 'source',
          );
          if (!citation) return false;
          if (payload.title !== undefined) citation.title = payload.title.trim();
          if (payload.passage !== undefined) {
            citation.snippet = payload.passage.trim();
            citation.content = payload.passage.trim();
          }
          if (payload.source !== undefined) citation.source = payload.source.trim();
          if (payload.url !== undefined) citation.url = payload.url.trim();
          if (payload.kind) citation.kind = payload.kind;
          if (payload.reason !== undefined) {
            citation.reason = payload.reason === null ? undefined : payload.reason.trim();
          }
          citation.timestamp = new Date().toISOString();
          return true;
        },
        removeCitation: (id: string) => {
          citationRecords = citationRecords.filter((citation) => citation.id !== id);
        },
        clearConversationCitations: (conversationId: string) => {
          citationRecords = citationRecords.filter(
            (citation) => citation.conversationId !== conversationId,
          );
        },
        getConversationCitations: (conversationId: string) =>
          citationRecords.filter(
            (citation) => citation.conversationId === conversationId,
          ),
        getConversationContextCitations: (conversationId: string) =>
          citationRecords.filter(
            (citation) =>
              citation.conversationId === conversationId &&
              citation.scope === 'context',
          ),
        getConversationSourceCitations: (conversationId: string) =>
          sortSourceCitations(
            citationRecords.filter(
              (citation) =>
                citation.conversationId === conversationId &&
                citation.scope === 'source',
            ),
          ),
        pruneConversationCitations: (conversationId: string, keepMessageIds: string[]) => {
          const keepSet = new Set(keepMessageIds);
          citationRecords = citationRecords.filter(
            (citation) =>
              citation.conversationId !== conversationId ||
              keepSet.has(citation.messageId),
          );
        },
        pruneConversationSourceCitations: () => undefined,
      }),
    },
  }));

  mock.module('./useToolsStore', () => ({
    useToolsStore: {
      getState: () => toolsStoreState,
    },
  }));

  mock.module('./useAppStore', () => ({
    useAppStore: useAppStoreMock,
  }));

  mock.module('./useTerminalStore', () => ({
    useTerminalStore: {
      getState: () => ({
        addTerminalLine: () => undefined,
        sessions: Object.fromEntries(terminalSessionsFromChat),
        createSession: terminalCreateSessionFromChatMock,
        runCommand: terminalRunCommandFromChatMock,
        readSession: terminalReadSessionFromChatMock,
        killSession: terminalKillSessionFromChatMock,
      }),
    },
  }));

  mock.module('../services/streamingChat', () => ({
    streamChat: streamChatMock,
    cancelStream: mock(() => undefined),
    sendChatNonStreaming: sendChatNonStreamingMock,
    estimateCopilotSerializedPayloadTokens: estimateChatCompletionSerializedPayloadTokensMock,
    estimateChatCompletionSerializedPayloadTokens: estimateChatCompletionSerializedPayloadTokensMock,
  }));

  mock.module('../services/webFetch', () => ({
    fetchWebPage: fetchWebPageMock,
    extractDomain: (url: string) => new URL(url).hostname,
  }));

  mock.module('../services/preferences', () => ({
    ...actualPreferences,
  }));

  // These store tests replace transports and persistence with ports, including
  // browser-only scenarios. They do not establish native admission authority.
  mock.module('../services/chatAdmission', () => ({
    beginChatAdmission: (conversationId: string, turnId: string, attemptId: string, purpose: 'turn' | 'compaction' = 'turn') =>
      chatAdmissionBeginMock('store-unit-runtime', conversationId, turnId, attemptId, purpose),
    closeChatPreparation: async () => undefined,
    reserveChatResponse: async (context: { handle: string; runtime: string }, conversationId: string, messageId: string) => {
      if (!context.handle || !context.runtime || !conversationId || !messageId) throw new Error('Missing response reservation identity');
    },
    responseCopyAdmission: (messageId: string, admission: { kind: string }) => {
      if (!messageId || !['globalChat', 'conversation'].includes(admission.kind)) throw new Error('Missing response copy authority');
      return admission;
    },
    finishChatResponse: async (_context: unknown, _conversationId: string, _message: unknown, remove: () => boolean) => {
      if (!remove()) throw new Error('The saved recovery copy could not be removed.');
    },
    recoverChatResponse: async (_message: unknown, persist: () => Promise<void>, remove: () => boolean) => {
      if (responseRecoveryError) throw new Error(responseRecoveryError);
      await persist();
      if (!remove()) throw new Error('The saved recovery copy could not be removed.');
    },
    discardChatResponseCopy: async (_message: unknown, remove: () => boolean) => {
      if (!remove()) throw new Error('The saved recovery copy could not be removed.');
    },
    retireChatBrowser: retireComposerBrowserMock,
    ensureChatBrowser: async () => 'store-unit-runtime',
    beginChatIntent: async (identity: { conversationId: string; kind: string; id: string }, mutation = 'retain') => {
      if (identity.id === 'composer-draft') {
        composerAdmissions.push({ conversationId: identity.conversationId, mutation });
        await composerIntentGate?.();
      }
      if (!identity.conversationId || !identity.kind || !identity.id) throw new Error('Missing storage intent identity');
      return { kind: 'globalChat' as const, receipt: { operationId: crypto.randomUUID(), runtime: 'store-unit-runtime', revision: 0, identity } };
    },
    finishChatIntent: async () => undefined,
  }));
  mock.module('../services/tauriIpc', () => ({
    ...actualTauriIpc,
    isTauriAvailable: () => tauriAvailable,
    chatAdmissionFinishCompaction: async () => undefined,
    chatAdmissionBeginReconciliation: async (runtime: string, conversationId: string) => {
      if (runtime !== 'store-unit-runtime' || !conversationId) throw new Error('Missing browser inspection owner');
      return 'inspection:' + conversationId;
    },
    chatAdmissionCompleteReconciliation: async (runtime: string, handle: string, observed: import('../services/ipc/chatAdmission').ChatBrowserInspection) => {
      if (runtime !== 'store-unit-runtime' || !handle.startsWith('inspection:') ||
          !['queue','unsaved','approvals','questions','drafts','steers'].every(key => Array.isArray(observed[key as keyof typeof observed]))) throw new Error('Incomplete browser inspection');
      admissionInspections.push(structuredClone(observed));
      if (Object.values(observed).some(entries => entries.length)) throw new Error('Browser intentions pending');
    },
    chatAdmissionCompleteQuestionHandoff: async (context: { handle: string; runtime: string }, conversationId: string,
      responseMessageId: string, receipt: import('../services/ipc/chatAdmission').ChatIntentReceipt) => {
      if (!context.handle || !context.runtime || !responseMessageId || receipt.identity.kind !== 'question' ||
          receipt.identity.conversationId !== conversationId) throw new Error('Missing explicit questionnaire handoff');
    },
    listConversations: async () => chatSnapshotConversations,
    conversationMetadata: conversationMetadataMock,
    conversationImportArchives: async () => undefined,
    stateGetSnapshot: stateGetSnapshotMock,
    stateSetValue: stateSetValueMock,
    stateClear: stateClearMock,
    aiStreamChat: async (params: {
      requestId: string;
      providerId: string;
      modelId: string;
      reasoningEffort?: string | null;
      conversationId?: string | null;
      messages: unknown[];
      tools?: unknown[];
      toolChoice?: string;
      parallelToolCalls?: boolean;
      workspacePath?: string | null;
      defaultWorkspacePath?: string | null;
      projectMounts?: Array<{
        projectId: string;
        mountName: string;
        workspacePath?: string | null;
        displayName: string;
      }>;
      virtualRootEnabled?: boolean | null;
      focusedProjectId?: string | null;
      allowedToolIds?: string[];
    }) => {
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke('ai_stream_chat', {
        request: {
          request_id: params.requestId,
          provider_id: params.providerId,
          model_id: params.modelId,
          reasoning_effort: params.reasoningEffort ?? null,
          conversation_id: params.conversationId ?? null,
          messages: params.messages,
          tools: params.tools ?? [],
          tool_choice: params.toolChoice ?? 'auto',
          parallel_tool_calls: params.parallelToolCalls ?? false,
          workspace_path: params.workspacePath ?? null,
          default_workspace_path: params.defaultWorkspacePath ?? null,
          project_mounts: (params.projectMounts ?? []).map((mount) => ({
            project_id: mount.projectId,
            mount_name: mount.mountName,
            workspace_path: mount.workspacePath ?? null,
            display_name: mount.displayName,
          })),
          virtual_root_enabled: params.virtualRootEnabled ?? null,
          focused_project_id: params.focusedProjectId ?? null,
          allowed_tool_ids: params.allowedToolIds ?? [],
        },
      });
    },
    aiCancelStream: async (requestId: string) => {
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke('ai_cancel_stream', { requestId });
    },
    createConversation: createConversationMock,
    createMessage: createMessageMock,
    dbGetConversationCompactionState: dbGetConversationCompactionStateMock,
    dbUpsertConversationCompactionState: dbUpsertConversationCompactionStateMock,
    getConversationToolboxState: getConversationToolboxStateMock,
    upsertConversationToolboxState: upsertConversationToolboxStateMock,
    deleteConversationToolboxState: deleteConversationToolboxStateMock,
    deleteConversation: deleteConversationMock,
    deleteConversations: deleteConversationsMock,
    dbGetAppSetting: dbGetAppSettingMock,
    dbSetAppSetting: dbSetAppSettingMock,
    // Unit IO port. Native SQLite tests prove the reserved writer's admission and scope checks.
    chatAdmissionWriteApprovalRegistry: async (conversationId: string,
      admission: import('../services/ipc/chatAdmission').ChatIntentAdmission,
      expected: string | null, value: string | null) => {
      if (!conversationId || !admission || admission.kind !== 'globalChat' ||
          admission.receipt.identity.conversationId !== conversationId || admission.receipt.identity.kind !== 'approval') {
        throw new Error('Missing explicit approval admission');
      }
      const key = 'toolApprovalRecovery:v1';
      const current = appSettingValues.get(key) ?? null;
      if (current === value) return;
      if (current !== expected) throw new Error('Stale approval registry');
      if (value === null) await dbDeleteAppSettingMock(key);
      else await dbSetAppSettingMock({ key, valueJson: value });
    },
    dbCompareAndSwapAppSetting: dbCompareAndSwapAppSettingMock,
    dbDeleteAppSetting: dbDeleteAppSettingMock,
    getChatBootstrapSnapshot: getChatBootstrapSnapshotMock,
    getChatSnapshot: getChatSnapshotMock,
    importMessages: importMessagesMock,
    listMessages: listMessagesMock,
    dbPilotImageMessageIds: dbPilotImageMessageIdsMock,
    dbPilotMessageImages: dbPilotMessageImagesMock,
    getConversation: getConversationMock,
    getConversationSourceSnapshot: getConversationSourceSnapshotMock,
	    getToolModePolicy: getToolModePolicyMock,
	    skillsGet: async ({ skillId }: { skillId: string }) => {
	      const { useSkillsStore } = await import('./useSkillsStore');
	      const skill = useSkillsStore.getState().getSkillById(skillId) ?? createSkillManifest({ id: skillId });
	      return {
	        skill,
	        body: '# Instructions\nUse loaded skill body.',
	      };
	    },
	    skillsList: async () => ({ skills: [] }),
	    skillsReadResource: async ({ skillId, resourcePath }: { skillId: string; resourcePath: string }) => ({
	      skillId,
	      path: resourcePath,
	      content: 'resource content',
	    }),
    skillsRunScript: async ({ skillId, scriptPath }: { skillId: string; scriptPath: string }) => ({
	      skillId,
	      scriptPath,
	      stdout: 'script result',
	      stderr: '',
	      exitCode: 0,
	      timedOut: false,
	      truncated: false,
    }),
    fsExists: fsExistsMock,
    fsReadFileWithOptions: fsReadFileWithOptionsMock,
    repositoryInstructionsLoad: repositoryInstructionsLoadMock,
	    fsWriteFile: fsWriteFileMock,
	    fsDelete: fsDeleteMock,
	    updateMessage: updateMessageMock,
    deleteMessagesAfter: deleteMessagesAfterMock,
    deleteConversationTurn: deleteConversationTurnMock,
    dbTrimConversationReplay: dbTrimConversationReplayMock,
    dbPrepareConversationReplay: dbPrepareConversationReplayMock,
    dbRestoreConversationReplay: dbRestoreConversationReplayMock,
    dbCompleteConversationReplay: dbCompleteConversationReplayMock,
    dbMarkConversationReplayLaunched: dbMarkConversationReplayLaunchedMock,
    dbFinalizeConversationReplay: dbFinalizeConversationReplayMock,
    updateConversationDetails: updateConversationDetailsMock,
    renameConversation: renameConversationMock,
    updateConversationAISelection: updateConversationAISelectionMock,
    updateConversationScope: updateConversationScopeMock,
  }));

  mock.module('../services/projectExecutionContext', () => ({
    resolveProjectExecutionContext: mock((input: Parameters<typeof actualResolveProjectExecutionContext>[0]) => useRealProjectExecutionContextForTest ? actualResolveProjectExecutionContext(input) : ({
      groupName: 'Macro',
      groupId: 'group-1',
      projectName: 'Web',
      projectId: 'project-1',
      focusedProjectId: 'project-1',
      projectIds: ['project-1'],
      actionableProjectIds: ['project-1'],
      contextProjectIds: [],
      taskId: null,
      branchName: projectGroups[0]?.projects[0]?.gitSetupState === 'not_git' ? null : 'develop',
      workspacePath: 'C:/repos/web',
      defaultWorkspacePath: 'C:/repos/web/.macro/worktrees/task-1',
      workspacePathsByProjectId: {
        'project-1': 'C:/repos/web/.macro/worktrees/task-1',
      },
      virtualRootEnabled: false,
      projectMounts: [
        {
          projectId: 'project-1',
          groupId: 'group-1',
          mountName: 'web',
          displayName: 'Web',
          workspacePath: 'C:/repos/web/.macro/worktrees/task-1',
          isReadOnly: false,
          executionMode:
            projectGroups[0]?.projects[0]?.gitSetupState === 'not_git' &&
            projectGroups[0]?.projects[0]?.directEdit
              ? 'direct'
              : 'git',
        },
        {
          projectId: 'project-2',
          groupId: 'group-1',
          mountName: 'api',
          displayName: 'API',
          workspacePath: 'C:/repos/api/.macro/worktrees/task-1',
          isReadOnly: true,
          executionMode: 'git',
        },
      ],
    })),
  }));

};

const chatSubscriptionDisposers = new Set<() => void>();
afterEach(() => {
  for (const stop of chatSubscriptionDisposers) stop();
  chatSubscriptionDisposers.clear();
});
const loadChatStore = async () => {
  importCounter += 1;
  const module = await import(`./useChatStore.ts?test=${importCounter}`);
  chatSubscriptionDisposers.add(module.useChatStore.getState().startSubscriptions());
  return module;
};

const waitForToolboxPersistence = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const loadAiSelectionsPreference = async () => {
  const preferences = await import('../services/preferences');
  return preferences.loadPreference(preferences.PREF_KEYS.AI_CONTEXT_SELECTIONS);
};

const saveAiSelectionsPreference = async (value: unknown) => {
  const preferences = await import('../services/preferences');
  await preferences.savePreference(preferences.PREF_KEYS.AI_CONTEXT_SELECTIONS, value);
};

const savePreferenceForTest = async (key: string, value: unknown) => {
  const preferences = await import('../services/preferences');
  await preferences.savePreference(
    key as (typeof preferences.PREF_KEYS)[keyof typeof preferences.PREF_KEYS],
    value,
  );
};

const createConversation = (id: string, projectId = 'project-1'): Conversation => ({
  id,
  title: `Conversation ${id}`,
  description: '',
  scope_mode: 'Chat',
  task_id: null,
  group_id: 'group-1',
  project_id: projectId,
  provider_id: null,
  model_id: null,
  reasoning_effort: null,
  last_message: '',
  message_count: 0,
  updated_at: '2026-03-19T00:00:00.000Z',
  is_unread: false,
});

const createChatSnapshotConversation = (
  id: string,
  overrides: Partial<ChatSnapshotConversationRecord> = {}
): ChatSnapshotConversationRecord => ({
  id,
  title: overrides.title ?? `Conversation ${id}`,
  description: overrides.description ?? '',
  scope_mode: overrides.scope_mode ?? 'Chat',
  task_id: overrides.task_id ?? null,
  group_id: overrides.group_id ?? 'group-1',
  project_id: overrides.project_id ?? 'project-1',
  provider_id: overrides.provider_id ?? null,
  model_id: overrides.model_id ?? null,
  reasoning_effort: overrides.reasoning_effort ?? null,
  last_message: overrides.last_message ?? '',
  message_count: overrides.message_count ?? 0,
  updated_at: overrides.updated_at ?? '2026-03-19T00:00:00.000Z',
});

const createTranscriptEntry = (
  overrides: Partial<{ id: string; role: 'user' | 'assistant'; content: string; createdAt: string }> = {}
) => ({
  id: overrides.id ?? 'm-1',
  role: overrides.role ?? 'assistant',
  content: overrides.content ?? 'Architect transcript entry',
  createdAt: overrides.createdAt ?? '2026-03-19T00:01:00.000Z',
});

const createChatMessageRecord = (
  overrides: Partial<{
    id: string;
    conversation_id: string;
    role: 'user' | 'assistant';
    content: string;
    created_at: string;
  }> = {}
) => ({
  id: overrides.id ?? 'm-1',
  conversation_id: overrides.conversation_id ?? 'plan-conv',
  role: overrides.role ?? 'assistant',
  content: overrides.content ?? 'Architect transcript entry',
  created_at: overrides.created_at ?? '2026-03-19T00:01:00.000Z',
});

const createIdleChatStoreState = (overrides: Record<string, unknown> = {}) => ({
  conversations: [],
  messages: [],
  selectedConversationId: null,
  selectedConversationIdsByMode: {},
  isLoading: false,
  isStreaming: false,
  lastError: null,
  abortController: null,
  messageImagesByMessageId: {},
  composerContextRefs: [],
  ...overrides,
});

const createArchitectStoreState = (params: {
  conversations?: Conversation[];
  messages?: Array<Record<string, unknown>>;
  selectedConversationId?: string | null;
  selectedConversationIdsByMode?: Record<string, string>;
} = {}) =>
  createIdleChatStoreState({
    conversations: params.conversations ?? [createConversation('plan-conv')],
    messages: params.messages ?? [],
    selectedConversationId: params.selectedConversationId ?? 'plan-conv',
    selectedConversationIdsByMode: params.selectedConversationIdsByMode ?? { Architect: 'plan-conv' },
  });

const setArchitectStoreState = (
  useChatStore: { setState: (state: Record<string, unknown>) => void },
  params: Parameters<typeof createArchitectStoreState>[0] = {}
) => {
  useChatStore.setState(createArchitectStoreState(params));
};

const createImplementStoreState = (params: {
  conversationId: string;
  taskId: string;
  title?: string;
}) =>
  createIdleChatStoreState({
    conversations: [
      {
        ...createConversation(params.conversationId),
        scope_mode: 'Chat',
        task_id: params.taskId,
        title: params.title ?? 'Task - Implement checkout',
      },
    ],
    messages: [],
    selectedConversationId: params.conversationId,
    selectedConversationIdsByMode: { Chat: params.conversationId },
    sendState: 'idle',
  });

const setImplementStoreState = (
  useChatStore: { setState: (state: Record<string, unknown>) => void },
  params: Parameters<typeof createImplementStoreState>[0]
) => {
  useChatStore.setState(createImplementStoreState(params));
};

const flushAsyncWork = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const getLatestStreamOptions = <T extends Record<string, unknown> = Record<string, unknown>>() => {
  const lastCall = ((streamChatMock as unknown as {
    mock: { calls: Array<Array<unknown>> };
  }).mock.calls.at(-1)?.[0] ?? null) as T | null;
  expect(lastCall).not.toBeNull();
  if (!lastCall) {
    throw new Error('Expected streamChat options');
  }
  return lastCall;
};

const waitForStreamCallCount = async (expectedCallCount: number) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const callCount = ((streamChatMock as unknown as {
      mock: { calls: Array<Array<unknown>> };
    }).mock.calls.length);
    if (callCount >= expectedCallCount) {
      return;
    }
    await flushAsyncWork();
  }

  expect(
    ((streamChatMock as unknown as {
      mock: { calls: Array<Array<unknown>> };
    }).mock.calls.length),
  ).toBeGreaterThanOrEqual(expectedCallCount);
};

const waitForConversationDiagnostics = async (
  useChatStore: Awaited<ReturnType<typeof loadChatStore>>['useChatStore'],
  conversationId: string,
) => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const diagnostics =
      useChatStore.getState().contextDiagnosticsByConversationId[conversationId];
    if (diagnostics?.status === 'ready' || diagnostics?.status === 'error') {
      return diagnostics;
    }
    await flushAsyncWork();
  }
  return useChatStore.getState().contextDiagnosticsByConversationId[conversationId];
};

const getLatestArchitectToolHandler = () => {
  const lastCall = getLatestStreamOptions<{
    onToolCall?: (
      toolName: string,
      args: Record<string, unknown>,
      toolCallId?: string
    ) => Promise<unknown>;
  }>();
  expect(lastCall?.onToolCall).toBeDefined();
  if (!lastCall?.onToolCall) {
    throw new Error('Expected Architect tool handler');
  }
  return lastCall.onToolCall;
};

const sendArchitectMessageAndGetToolHandler = async (
  useChatStore: Awaited<ReturnType<typeof loadChatStore>>['useChatStore'],
  params: {
    conversationId?: string;
    content: string;
  }
) => {
  providerState.selectedSupportsNativeToolCalling = () => true;
  const preferences = await import('../services/preferences');
  await preferences.savePreference(preferences.PREF_KEYS.TOOL_RISK_LEVEL, 'yolo');
  await useChatStore.getState().sendMessage({
    conversationId: params.conversationId ?? 'plan-conv',
    content: params.content,
  });
  return getLatestArchitectToolHandler();
};

const createSkillManifest = (
  overrides: Partial<SkillManifest> = {},
): SkillManifest => ({
  id: 'global:agents:test-skill:aaa111',
  name: 'test-skill',
  description: 'Skill de test pour vérifier l’activation dans Macro.',
  contentHash: 'sha256:test-skill-content',
  rootPath: '/Users/test/.agents/skills/test-skill',
  skillFilePath: '/Users/test/.agents/skills/test-skill/SKILL.md',
  source: {
    kind: 'global',
    namespace: 'agents',
    projectId: null,
    projectName: null,
    rootPath: '/Users/test/.agents/skills',
    skillRootPath: '/Users/test/.agents/skills',
  },
  resources: [{ path: 'references/style.md', kind: 'reference', sizeBytes: 120 }],
  scripts: [{ path: 'scripts/check.sh', kind: 'script', sizeBytes: 80 }],
  validationErrors: [],
  isValid: true,
  ...overrides,
});

const installSkillActivationMock = (
  useSkillsStore: typeof import('./useSkillsStore')['useSkillsStore'],
) => {
  const activateSkill = mock(async (skillId: string, conversationId?: string) => {
    const skill = useSkillsStore.getState().getSkillById(skillId);
    if (conversationId) {
      useSkillsStore.setState((state) => ({
        activationsByConversationId: {
          ...state.activationsByConversationId,
          [conversationId]: [
            ...(state.activationsByConversationId[conversationId] ?? []),
            {
              skillId,
              activatedAt: '2026-03-19T00:00:00.000Z',
              body: '# Instructions\nUse loaded skill body.',
            },
          ],
        },
      }));
    }
    return [
      `<skill_content name="${skill?.name ?? skillId}" id="${skillId}">`,
      `# Skill: ${skill?.name ?? skillId}`,
      '',
      '## Instructions',
      '# Instructions',
      'Use loaded skill body.',
      '</skill_content>',
    ].join('\n');
  });
  useSkillsStore.setState({ activateSkill });
  return activateSkill;
};

const startImplementToolConversation = async (
  content = 'Travaille sur cette tâche.',
) => {
  providerState.selectedSupportsNativeToolCalling = () => true;
  appState.mode = 'Chat';
  await savePreferenceForTest('toolRiskLevel', 'yolo');

  const { useChatStore } = await loadChatStore();
  useChatStore.setState({
    conversations: [
      {
        ...createConversation('implement-conv'),
        scope_mode: 'Chat',
        task_id: null,
        title: 'Task - Implement checkout',
      },
    ],
    messages: [],
    selectedConversationId: 'implement-conv',
    selectedConversationIdsByMode: { Chat: 'implement-conv' },
    isLoading: false,
    isStreaming: false,
    sendState: 'idle',
    lastError: null,
    abortController: null,
    messageImagesByMessageId: {},
    composerContextRefs: [],
  });

  await useChatStore.getState().sendMessage({
    conversationId: 'implement-conv',
    content,
  });

  return {
    useChatStore,
    onToolCall: getLatestArchitectToolHandler(),
  };
};

let restoreConnectedTool: (() => void) | null = null;

/** Starts a Chat whose only external tool answers with whatever `callTool` returns. */
const startConnectedToolConversation = async (content: string) => {
  const { services } = await import('../services');
  const original = {
    connect: services.mcpRuntimeConnect, catalog: services.mcpRuntimeRefreshCatalog, call: services.mcpRuntimeCallTool,
  };
  restoreConnectedTool = () => {
    services.mcpRuntimeConnect = original.connect;
    services.mcpRuntimeRefreshCatalog = original.catalog;
    services.mcpRuntimeCallTool = original.call;
  };
  const callTool = mock(async (): Promise<{ content: string; isError: boolean }> => ({ content: '', isError: false }));
  services.mcpRuntimeConnect = mock(async (selector) => ({
    key: { serverId: selector.serverId, projectId: null, projectIds: selector.projectIds, configGeneration: 1 },
    status: 'ready' as const, updatedAt: '2026-09-04T00:00:00Z',
  }));
  services.mcpRuntimeRefreshCatalog = mock(async (key) => ({
    key, tools: [{ id: 'mcp__project_docs__search', serverId: 'project_docs', name: 'search', enabled: true }],
  }));
  services.mcpRuntimeCallTool = callTool;
  useChatStoreScenarioContext.scopedTurnConfigurationForTest = {
    projectIds: ['project-1'], focusProjectId: 'project-1', riskLevel: 'yolo', maxTurns: null,
    models: {}, builtInTools: {}, modeTools: {}, allowedMcpServerIds: ['project_docs'],
    mcpServers: { project_docs: { enabled: true, name: 'Project docs', transport: { type: 'stdio', command: 'project-docs' } } },
  };
  return { ...await startImplementToolConversation(content), callTool };
};

const useChatStoreScenarioContext = {
  COMPACTED_STATE_MARKER,
  DEFAULT_PROVIDER_CONFIGS,
  appState,
  projectGroups,
  appSettingValues,
  dbSetAppSettingMock,
  dbDeleteAppSettingMock,
  createArchitectStoreState,
  buildManualCompactionLoad,
  createCitationId,
  createChatMessageRecord,
  createChatSnapshotConversation,
  createCommitRestoredSelectionMock,
  createConversation,
  createConversationMock,
  createDbConversationCompactionState,
  createDeferred,
  createIdleChatStoreState,
  createMessageMock,
  createSkillManifest,
  createTerminalSessionFromChatDto,
  createTranscriptEntry,
  dbCompleteConversationReplayMock,
  dbFinalizeConversationReplayMock,
  dbGetConversationCompactionStateMock,
  dbMarkConversationReplayLaunchedMock,
  chatAdmissionBeginMock,
  dbPrepareConversationReplayMock,
  dbRestoreConversationReplayMock,
  dbUpsertConversationCompactionStateMock,
  deleteConversationMock,
  deleteConversationTurnMock,
  deleteConversationsMock,
  deleteMessagesAfterMock,
  deleteConversationToolboxStateMock,
  emitProviderStoreUpdate,
  ensureCitationContentLoadedMock,
  executeWorkspaceToolMock,
  fetchWebPageMock,
  flushAsyncWork,
  fsReadFileWithOptionsMock,
  repositoryInstructionsLoadMock,
  fsExistsMock,
  fsWriteFileMock,
  fsDeleteMock,
  getChatBootstrapSnapshotMock,
  getChatSnapshotMock,
  getLatestArchitectToolHandler,
  getLatestStreamOptions,
  getConversationToolboxStateMock,
  getToolModePolicyMock,
  installSkillActivationMock,
  listMessagesMock,
  loadAiSelectionsPreference,
  loadChatStore,
  importMessagesMock,
  providerState,
  queueSendChatNonStreamingImplementation,
  registerUseChatStoreMocks,
  savePreferenceForTest,
  sendArchitectMessageAndGetToolHandler,
  sendChatNonStreamingMock,
  setImplementStoreState,
  setArchitectStoreState,
  setSendChatNonStreamingImplementation,
  saveAiSelectionsPreference,
  setSelectedProviderModelContext,
  toolboxStateByConversationId,
  streamChatMock,
  startImplementToolConversation,
  terminalCreateSessionFromChatMock,
  terminalRunCommandFromChatMock,
  terminalSessionsFromChat,
  toolsStoreState,
  syncMacroMetadataAfterStreamMock,
  updateConversationDetailsMock,
  updateConversationScopeMock,
  updateMessageMock,
  useAppStoreMock,
  useProviderStoreMock,
  updateConversationAISelectionMock,
  upsertConversationToolboxStateMock,
  waitForToolboxPersistence,
  waitForConversationDiagnostics,
  waitForStreamCallCount,
  async enableRealProjectExecutionContext() {
    const realModulePath = "../services/projectExecutionContext.ts?queue-tests";
    const real = await import(realModulePath);
    actualResolveProjectExecutionContext = real.resolveProjectExecutionContext;
    useRealProjectExecutionContextForTest = true;
  },
  get useRealProjectExecutionContext() { return useRealProjectExecutionContextForTest; },
  set useRealProjectExecutionContext(value: boolean) { useRealProjectExecutionContextForTest = value; },
  get tauriAvailable() {
    return tauriAvailable;
  },
  set tauriAvailable(value: boolean) {
    tauriAvailable = value;
  },
  get chatSnapshotConversations() {
    return chatSnapshotConversations;
  },
  set chatSnapshotConversations(value: ChatSnapshotConversationRecord[]) {
    chatSnapshotConversations = value;
  },
  get chatSnapshotMessages() {
    return chatSnapshotMessages;
  },
  set chatSnapshotMessages(value: typeof chatSnapshotMessages) {
    chatSnapshotMessages = value;
  },
  get citationRecords() {
    return citationRecords;
  },
  set citationRecords(value: TestCitation[]) {
    citationRecords = value;
  },
  get scopedTurnConfigurationForTest() {
    return scopedTurnConfigurationForTest;
  },
  set scopedTurnConfigurationForTest(value: ScopedTurnConfiguration | null) {
    scopedTurnConfigurationForTest = value;
  },
  get gitBranchesByRepo() {
    return gitBranchesByRepo;
  },
  set gitBranchesByRepo(value: typeof gitBranchesByRepo) {
    gitBranchesByRepo = value;
  },
};

export type UseChatStoreScenarioContext = typeof useChatStoreScenarioContext;

describe('useChatStore ensureArchitectConversationForPlan', () => {
  let localStorageMock: LocalStorageMock;
  let releasePlanPorts: (() => void) | undefined;
  let releasePlanRuntimePorts: (() => void) | undefined;

  beforeEach(async () => {
    await registerUseChatStoreMocks();
    localStorageMock = createLocalStorageMock();
    (globalThis as { window?: unknown }).window = {
      localStorage: localStorageMock,
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      },
      cancelAnimationFrame: () => undefined,
    };
    (globalThis as { localStorage?: unknown }).localStorage = localStorageMock;

    activateComposerDraftWriter();
    appState.mode = 'Chat';
    appState.activeThemeId = 'macro-dark';
    appState.codeOverflowMode = 'wrap';
    const defaultProject = projectGroups[0]?.projects[0];
    projectGroups[0]?.projects.splice(1);
    if (defaultProject) {
      defaultProject.directEdit = false;
      defaultProject.gitSetupState = 'ready';
    }
    const { useSkillsStore } = await import('./useSkillsStore');
    useSkillsStore.setState({
      skills: [],
      settingsBySkillId: {},
      activationsByConversationId: {},
      isLoading: false,
      saving: false,
      lastError: null,
    });

    toolsStoreState.internalTools = Object.fromEntries(
      ALL_INTERNAL_TOOL_IDS.map((toolId) => [toolId, { id: toolId }])
    ) as Record<string, { id: string }>;
    toolsStoreState.lastError = null;
    toolsStoreState.loadSettings.mockClear();

    providerState.initialProviderConfigStatus = 'ready';
    providerState.providerConfigs = DEFAULT_PROVIDER_CONFIGS.map((provider) => ({ ...provider }));
    providerState.providers = [{ id: 'provider-1', name: 'Test provider', status: 'online' }];
    providerState.modelsByProvider = Object.fromEntries(
      Object.entries(DEFAULT_MODELS_BY_PROVIDER).map(([providerId, models]) => [
        providerId,
        models.map((model) => ({ ...model })),
      ]),
    ) as Record<string, Array<{ id: string; name: string; isEnabled: boolean }>>;
    providerState.selectedProviderId = 'provider-1';
    providerState.selectedModelId = 'model-1';
    providerState.selectedReasoningEffort = null;
    providerState.selectedSupportsNativeToolCalling = () => true;
    providerState.commitRestoredSelection = createCommitRestoredSelectionMock();
    providerState.loadProviderModels.mockClear();
    providerState.scanModelsForProvider.mockClear();
    providerState.markProviderReachable.mockClear();
    providerState.selectModel.mockClear();
    providerState.selectProvider.mockClear();
    providerState.selectReasoningEffort.mockClear();
    providerStoreSubscribers.clear();
    gitBranchesByRepo = {};
    appStoreSubscribers.clear();
    citationCounter = 0;
    citationRecords = [];
    citationPersistenceError = null;
    ensureCitationContentLoadedMock.mockClear();
    ensureCitationContentLoadedMock.mockImplementation(async (id: string) =>
      citationRecords.find((citation) => citation.id === id) ?? null
    );
    tauriAvailable = false;
    scopedTurnConfigurationForTest = null;
    dbConversationCounter = 0;
    dbMessageCounter = 0;
    chatSnapshotConversations = [];
    chatSnapshotMessages = [];
    admissionInspections.length = 0;
    responseRecoveryError = undefined;
    composerIntentGate = undefined;
    composerAdmissions.length = 0;
    retireComposerBrowserMock.mockClear();
    appSettingValues.clear();
    nativePreferenceValues = {};
    stateGetSnapshotMock.mockClear();
    stateSetValueMock.mockClear();
    stateClearMock.mockClear();
    dbGetAppSettingMock.mockClear();
    dbSetAppSettingMock.mockClear();
    dbCompareAndSwapAppSettingMock.mockClear();
    dbDeleteAppSettingMock.mockClear();
    streamChatMock.mockClear();
    executeWorkspaceToolMock.mockClear();
    sendChatNonStreamingMock.mockClear();
    fetchWebPageMock.mockClear();
    fsReadFileWithOptionsMock.mockClear();
    fsReadFileWithOptionsMock.mockImplementation(async () => ({
      content: 'Workspace file body from disk.',
      language: 'typescript',
      is_binary: false,
      size: 30,
      encoding: 'utf-8',
    }));
    repositoryInstructionsLoadMock.mockClear();
    repositoryInstructionsLoadMock.mockImplementation(async () => ({
      sources: [],
      issues: [],
      totalBytes: 0,
      fileLimit: 16,
      byteLimit: 64 * 1024,
    }));
    fsExistsMock.mockClear();
    fsExistsMock.mockImplementation(async () => true);
    fsWriteFileMock.mockClear();
    fsWriteFileMock.mockImplementation(async (params) => ({
      path: params.path,
      bytes_written: new TextEncoder().encode(params.content).length,
      created: false,
      revision: 'written-revision',
    }));
    fsDeleteMock.mockClear();
    fsDeleteMock.mockImplementation(async () => undefined);
    getToolModePolicyMock.mockClear();
    syncMacroMetadataAfterStreamMock.mockClear();
    getChatSnapshotMock.mockClear();
    getChatBootstrapSnapshotMock.mockClear();
    listMessagesMock.mockClear();
    dbPilotImageMessageIdsMock.mockReset();
    dbPilotImageMessageIdsMock.mockImplementation(async () => []);
    dbPilotMessageImagesMock.mockReset();
    dbPilotMessageImagesMock.mockImplementation(async () => []);
    getConversationSourceSnapshotMock.mockClear();
    updateConversationDetailsMock.mockClear();
    renameConversationMock.mockClear();
    createConversationMock.mockClear();
    createMessageMock.mockClear();
    dbGetConversationCompactionStateMock.mockClear();
    dbUpsertConversationCompactionStateMock.mockClear();
    toolboxStateByConversationId.clear();
    getConversationToolboxStateMock.mockClear();
    getConversationToolboxStateMock.mockImplementation(async (conversationId: string) =>
      toolboxStateByConversationId.get(conversationId) ?? null
    );
    upsertConversationToolboxStateMock.mockClear();
    deleteConversationToolboxStateMock.mockClear();
    updateConversationAISelectionMock.mockClear();
    deleteConversationMock.mockClear();
    deleteConversationTurnMock.mockClear();
    deleteConversationsMock.mockClear();
    updateConversationScopeMock.mockClear();
    updateMessageMock.mockClear();
    deleteMessagesAfterMock.mockClear();
    dbTrimConversationReplayMock.mockClear();
    dbTrimConversationReplayMock.mockImplementation(async () => undefined);
    chatAdmissionBeginMock.mockClear();
    dbPrepareConversationReplayMock.mockClear();
    dbPrepareConversationReplayMock.mockImplementation(async () => undefined);
    dbRestoreConversationReplayMock.mockClear();
    dbRestoreConversationReplayMock.mockImplementation(async () => true);
    dbCompleteConversationReplayMock.mockClear();
    dbCompleteConversationReplayMock.mockImplementation(async () => undefined);
    dbMarkConversationReplayLaunchedMock.mockClear();
    dbMarkConversationReplayLaunchedMock.mockImplementation(async () => undefined);
    dbFinalizeConversationReplayMock.mockClear();
    dbFinalizeConversationReplayMock.mockImplementation(async () => undefined);
    importMessagesMock.mockClear();
    terminalSessionsFromChat.clear();
    terminalCreateSessionFromChatMock.mockClear();
    terminalRunCommandFromChatMock.mockClear();
    terminalReadSessionFromChatMock.mockClear();
    terminalKillSessionFromChatMock.mockClear();
    resetSendChatNonStreamingImplementation();
    toolsStoreState.loadSettings.mockClear();
    toolsStoreState.getEnabledChatToolIds = () => [
      'skill_activate',
      'skill_read_resource',
      'skill_run_script',
      'read_file',
      'web_fetch',
      'question',
      'mark_source_passage',
      'read_sources',
      'edit_source_passage',
      'terminal_create_session',
      'terminal_run',
      'terminal_read',
      'terminal_kill',
    ];
    toolsStoreState.getEnabledMCPToolIds = () => [];
    toolsStoreState.getEnabledMCPTools = () => [];
    toolsStoreState.getMCPToolById = () => null;
    toolsStoreState.callMCPTool.mockClear();
    appState.switchProjectContext.mockClear();
  });

  afterEach(async () => {
    restoreConnectedTool?.();
    restoreConnectedTool = null;
    await drainComposerDraftWrites().catch(() => undefined);
    releasePlanRuntimePorts?.();
    releasePlanRuntimePorts = undefined;
    releasePlanPorts?.();
    releasePlanPorts = undefined;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: originalLocalStorage,
    });
    mock.restore();
  });

  afterAll(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: originalLocalStorage,
    });
    mock.restore();
  });

  it('opens a blueprint conversation and edits only its document without repository scope', async () => {
    appState.mode = 'Architect';
    const { architectLibrary } = await import('../services/ipc/architectLibrary');
    const { useArchitectLibraryStore: library } = await import('./useArchitectLibraryStore');
    const { useAgsdlStore: editor, agsdlSessionKey } = await import('./useAgsdlStore');
    const { createExampleDocument } = await import('../services/agsdl/examples');
    const previousLibrary = library.getState();
    try {
      await useChatStoreScenarioContext.enableRealProjectExecutionContext();
      const a = { id: 'first', projectId: 'library', name: 'Same', archived: false, history: null, revision: 1,
        origin: null, document: createExampleDocument('feature'), conversationId: 'first-chat' };
      const b = { ...a, id: 'second', conversationId: 'second-chat', document: createExampleDocument('release') };
      const drafts = new Map([a,b].map(draft => [draft.id, draft]));
      const readDraft = spyOn(architectLibrary, 'getDraft').mockImplementation(async id => drafts.get(id)!);
      const { document, revision } = a;
      spyOn(architectLibrary, 'getVersion').mockResolvedValue({ blueprintId: a.id, revision, document, number: 1, note: null });
      spyOn(architectLibrary, 'listBlueprints').mockResolvedValue([a,b]);
      spyOn(architectLibrary, 'listVersions').mockResolvedValue([]);
      spyOn(architectLibrary, 'ensureConversation').mockImplementation(async id => drafts.get(id)!);
      const save = spyOn(architectLibrary, 'saveDraft').mockImplementation(async (id, revision, document) =>
        ({ ...drafts.get(id)!, document, revision: revision + 1 }));
      chatSnapshotConversations = [a,b].map(draft => ({ ...createChatSnapshotConversation(draft.conversationId), scope_mode: 'Architect', project_id: null, group_id: null }));
      await library.getState().selectBlueprint(a.projectId,a.id);
      const { useChatStore: chat } = await loadChatStore();
      chat.setState(createIdleChatStoreState({ conversations: [] }));
      expect(await chat.getState().ensureConversationForCurrentMode()).toBe(a.conversationId);
      expect(chat.getState().activeContextKey).toBe(JSON.stringify(["Architect", a.id, null]));
      const target = { blueprintId: a.id };
      const session = editor.getState().sessions[agsdlSessionKey(target)];
      const scopedStarted = createDeferred<void>();
      const scopedReady = createDeferred<ScopedTurnConfiguration | null>();
      const configuration = await import('../services/configurationClient');
      const originalLoad = configuration.loadScopedTurnConfiguration;
      const load = spyOn(configuration, 'loadScopedTurnConfiguration').mockImplementationOnce(async () => {
        scopedStarted.resolve();
        return scopedReady.promise;
      }).mockImplementation(originalLoad);
      const sending = chat.getState().sendMessage({ conversationId: a.conversationId, content: 'Review this selection',
        contextRefs: [{ id: 'selection', kind: 'agsdl', title: 'Document',
          agsdl: { ...target, document: 'agsdl', id: 'selection', title: 'Document', path: '',
            conversationId: a.conversationId, version: session.version, persistedRevision: session.persistedRevision } }] });
      try {
        await Promise.race([scopedStarted.promise, sending]);
        editor.getState().replace(target, b.document.source);
        scopedReady.resolve(null);
        await expect(sending).rejects.toThrow('agsdl.staleChatSelection');
        expect(chat.getState().getConversationMessages(a.conversationId)).toHaveLength(0);
        expect(streamChatMock).not.toHaveBeenCalled();
        editor.setState({ sessions: {} });
        editor.getState().openBlueprintDocument(a);
      } finally {
        scopedReady.resolve(null);
        load.mockRestore();
      }

      const tool = await sendArchitectMessageAndGetToolHandler(chat, { conversationId: a.conversationId, content: 'Edit this blueprint' });
      const read = JSON.parse(String(await tool('agsdl_get', {})));
      expect(read.blueprint_id).toBe(a.id);
      expect(read.source).toBe(a.document.source);
      await tool('agsdl_update', { blueprint_id: a.id, expected_revision: read.revision, source: b.document.source });
      expect(save).toHaveBeenCalledWith(a.id, 1, expect.objectContaining({ source: b.document.source }));
      await library.getState().selectVersion(1);
      expect(await chat.getState().ensureConversationForCurrentMode()).toBe(a.conversationId);
      expect(chat.getState().activeContextKey).toBe(JSON.stringify(["Architect", a.id, null]));
      const currentRead = JSON.parse(String(await tool('agsdl_get', {}, 'read-draft-while-viewing-version')));
      expect(currentRead.source).toBe(b.document.source);
      expect(editor.getState().sessions[agsdlSessionKey({ blueprintId: a.id, number: 1 })].source).toBe(a.document.source);
      const readResult = Promise.withResolvers<typeof a>();
      readDraft.mockImplementationOnce(() => readResult.promise);
      const back = library.getState().selectVersion(null);
      const assertChatBlocked = async () => {
        expect(await chat.getState().ensureConversationForCurrentMode()).toBe(a.conversationId);
        await expect(chat.getState().sendMessage({ conversationId: a.conversationId, content: 'Send while returning' }))
          .rejects.toThrow('Open the editable blueprint');
        expect(chat.getState().selectedConversationId).toBe(a.conversationId);
      };
      await assertChatBlocked();
      readResult.reject(new Error('Unable to read the draft'));
      await back;
      await assertChatBlocked();
      await library.getState().selectVersion(null);
      expect(await chat.getState().ensureConversationForCurrentMode()).toBe(a.conversationId);
      await library.getState().selectBlueprint(b.projectId,b.id);
      expect(await chat.getState().ensureConversationForCurrentMode()).toBe(b.conversationId);
      await tool('agsdl_update', { blueprint_id: a.id, expected_revision: read.revision, source: a.document.source }, 'late-update');
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      useRealProjectExecutionContextForTest = false;
      library.setState(previousLibrary);
    }
  });

  it('recovers a repaired blueprint composer draft only with owner evidence and current selections', async () => {
    appState.mode = 'Architect';
    const { architectLibrary } = await import('../services/ipc/architectLibrary');
    const { useArchitectLibraryStore: library } = await import('./useArchitectLibraryStore');
    const { useAgsdlStore: editor, agsdlSessionKey } = await import('./useAgsdlStore');
    const { createExampleDocument } = await import('../services/agsdl/examples');
    const previousLibrary = library.getState();
    const previousSessions = editor.getState().sessions;
    try {
      await useChatStoreScenarioContext.enableRealProjectExecutionContext();
      const blueprint = {
        id: 'first', projectId: 'library', name: 'Design', archived: false, history: null, revision: 1,
        origin: null, document: createExampleDocument('feature'), conversationId: 'old-chat',
      };
      const repaired = { ...blueprint, conversationId: 'private-chat' };
      chatSnapshotConversations = [blueprint, repaired].map(draft => ({
        ...createChatSnapshotConversation(draft.conversationId), scope_mode: 'Architect', project_id: null, group_id: null,
      }));
      // The backend may already have repaired the chat on a previous open.
      library.setState({ draft: repaired, projectId: blueprint.projectId, blueprintId: blueprint.id, draftStatus: 'idle', versionNumber: null });
      const { useChatStore: chat } = await loadChatStore();
      const ensure = spyOn(architectLibrary, 'ensureConversation');
      const fromKey = 'conversation:old-chat';
      const toKey = 'conversation:private-chat';
      const image = { id: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', createdAt: '2026-01-01' };
      editor.setState({ sessions: {} });
      for (const test of [
        { owned: true, selection: 'none', moved: true },
        { owned: false, selection: 'current', moved: true },
        { owned: false, selection: 'none', moved: false },
        { owned: false, selection: 'stale', moved: false },
        { owned: false, selection: 'missing-path', moved: false },
        { owned: true, selection: 'other-blueprint', moved: false },
        { owned: true, selection: 'current', moved: false, existing: true },
        { owned: true, selection: 'stale', moved: true },
      ]) {
        editor.getState().openBlueprintDocument(blueprint);
        const session = editor.getState().sessions[agsdlSessionKey({ blueprintId: blueprint.id })];
        const selection = { id: 'selection', kind: 'agsdl' as const, title: 'Document', data: {
          id: 'selection', title: 'Document', document: 'agsdl' as const,
          blueprintId: test.selection === 'other-blueprint' ? 'second' : blueprint.id,
          conversationId: blueprint.conversationId, version: session.version,
          persistedRevision: test.selection === 'stale' ? 0 : session.persistedRevision,
          path: test.selection === 'missing-path' ? '/no-such-field' : '',
        } };
        const saved = { text: 'Find the original note', images: [image],
          contextRefs: test.selection === 'none' ? [] : [selection] };
        const newer = { text: 'Keep my new draft', images: [], contextRefs: [] };
        chat.setState(createIdleChatStoreState({
          composerDraftsByContextKey: { [fromKey]: saved, ...(test.existing ? { [toKey]: newer } : {}) },
        }));
        ensure.mockResolvedValue({ ...repaired, draftRecovery: {
          fromConversationId: blueprint.conversationId, toConversationId: repaired.conversationId, owned: test.owned,
        } });
        const selected = await chat.getState().ensureConversationForCurrentMode();
        expect(chat.getState().lastError).toBeNull();
        expect(selected).toBe(repaired.conversationId);
        expect(chat.getState().getComposerDraftForContext(fromKey)).toEqual(test.moved ? null : saved);
        expect(chat.getState().getComposerDraftForContext(toKey)).toEqual(test.existing ? newer : test.moved ? {
          ...saved,
          contextRefs: test.selection === 'current'
            ? [{ ...selection, data: { ...selection.data, conversationId: repaired.conversationId } }]
            : [],
        } : null);
      }
      await drainComposerDraftWrites();
      const persisted = readComposerDraftsFromStorage();
      expect(persisted[fromKey]).toBeUndefined();
      expect(persisted[toKey]).toEqual({ text: 'Find the original note', images: [image], contextRefs: [] });
    } finally {
      useRealProjectExecutionContextForTest = false;
      library.setState(previousLibrary);
      editor.setState({ sessions: previousSessions });
    }
  });

  it('expires inherited approvals on default changes and preserves explicit choices at the same level', async () => {
    const { useConfigStore } = await import('./useConfigStore');
    const { useChatStore } = await loadChatStore();
    const before = useConfigStore.getState().snapshot;
    const changeDefault = (riskLevel: string) => useConfigStore.setState({
      snapshot: { schemaVersion: 1, effective: { tools: { riskLevel } }, documents: [], projectEffective: {},
        diagnostics: [], provenance: [], pendingRestartPaths: [] },
    });
    const grant = { toolId: 'web_fetch', rememberKey: 'domain:example.invalid', createdAt: '2026-01-01T00:00:00Z' };
    const grants = () => useChatStore.getState().conversationApprovalGrantsByConversationId;
    try {
      changeDefault('automatic');
      useChatStore.setState(createIdleChatStoreState({
        conversationApprovalGrantsByConversationId: {
          inherited: [{ ...grant, permissionSource: 'default' }],
          pinned: [{ ...grant, permissionSource: 'explicit' }],
        },
      }));
      changeDefault('automatic');
      expect(grants().inherited).toHaveLength(1);
      changeDefault('strict');
      expect(grants().inherited).toBeUndefined();
      changeDefault('automatic');
      expect(grants().inherited).toBeUndefined();
      expect(grants().pinned).toHaveLength(1);
    } finally {
      useConfigStore.setState({ snapshot: before });
    }
  });

  it('changes only the selected conversation and clears its remembered approvals after a successful save', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const conversation = { ...createConversation('permission-chat'), scope_mode: 'Chat' as const };
    const grant = { toolId: 'web_fetch', rememberKey: 'example', createdAt: '2026-01-01T00:00:00Z' };
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [conversation], selectedConversationId: conversation.id,
      conversationApprovalGrantsByConversationId: { [conversation.id]: [grant], other: [grant] },
    }));
    const change = useChatStore.getState().setConversationPermission;
    await expect(change('other', 'yolo')).rejects.toThrow();
    expect(appSettingValues.has('assistantPermission:other')).toBe(false);
    dbSetAppSettingMock.mockRejectedValueOnce(new Error('Save failed'));
    await expect(change(conversation.id, 'strict')).rejects.toThrow('Save failed');
    expect(useChatStore.getState().conversationApprovalGrantsByConversationId[conversation.id]).toEqual([grant]);
    await change(conversation.id, 'strict');
    expect(appSettingValues.get('assistantPermission:permission-chat')).toBe('"strict"');
    expect(useChatStore.getState().conversationApprovalGrantsByConversationId).toEqual({ other: [grant] });
  });

  it('inspects actual questionnaire history and removes a stale draft after a saved human reply without sending', async () => {
    appState.mode = 'Chat'; tauriAvailable = true;
    const conversation = { ...createConversation('inspection-chat'), scope_mode: 'Chat' as const };
    chatSnapshotConversations = [{ ...conversation, description: null, group_id: null, project_id: null }];
    chatSnapshotMessages = [{ id:'question',conversation_id:conversation.id,role:'assistant',
      content:'Choose a direction.\n[quick-replies]\n- First\n- Second\n- Third\n[/quick-replies]',created_at:'2026-10-01T00:00:00Z' }];
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({ conversations:[conversation],selectedConversationId:conversation.id }));
    await expect(useChatStore.getState().reconcileConversationAdmission(conversation.id)).rejects.toThrow('Browser intentions pending');
    expect(admissionInspections.at(-1)?.questions).toEqual(['question']);
    window.localStorage.setItem('macro_chat_questionnaire_drafts', JSON.stringify({ [conversation.id]: {
      mode:'pending_reply',assistantMessageId:'question',currentStepIndex:0,answersByStepId:{q1:'First'},draftTextByStepId:{},
    } }));
    chatSnapshotMessages.push({ id:'answer',conversation_id:conversation.id,role:'user',content:'First',created_at:'2026-10-01T00:00:01Z' });
    await useChatStore.getState().reconcileConversationAdmission(conversation.id);
    expect(JSON.parse(window.localStorage.getItem('macro_chat_questionnaire_drafts')!)).toEqual({});
    expect(admissionInspections.at(-1)?.questions).toEqual([]);
    expect(createMessageMock).not.toHaveBeenCalled();
    expect(streamChatMock).not.toHaveBeenCalled();
    expect(sendChatNonStreamingMock).not.toHaveBeenCalled();
  });

  it('does not certify a browser inspection when a durable reader cannot inspect all saved data', async () => {
    appState.mode = 'Chat'; tauriAvailable = true;
    const conversation = { ...createConversation('inspection-invalid'), scope_mode:'Chat' as const };
    chatSnapshotConversations=[{ ...conversation, description: null, group_id: null, project_id: null }];
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({ conversations:[conversation],selectedConversationId:conversation.id }));
    window.localStorage.setItem('macro_chat_questionnaire_drafts','{unknown');
    await expect(useChatStore.getState().reconcileConversationAdmission(conversation.id)).rejects.toThrow();
    expect(admissionInspections).toHaveLength(0);
    expect(window.localStorage.getItem('macro_chat_questionnaire_drafts')).toBe('{unknown');
    expect(streamChatMock).not.toHaveBeenCalled();
  });

  it('skips a repeated pagehide snapshot after the delayed composer save succeeds', async () => {
    const { useChatStore } = await loadChatStore();
    useChatStore.setState({ composerDraftsByContextKey: {} });
    const key = 'context:Chat::none';
    const draft = { text: 'unchanged', images: [], contextRefs: [] };
    const clone = spyOn(globalThis, 'structuredClone');
    const write = spyOn(localStorageMock, 'setItem');
    const save = useChatStore.getState().saveComposerDraftForContext;
    save(key, draft);
    await drainComposerDraftWrites();
    const confirmed = useChatStore.getState().composerDraftsByContextKey;
    save(key, { ...draft, images: [], contextRefs: [] });
    await drainComposerDraftWrites();
    expect(write.mock.calls.filter(([name]) => name === 'macro_chat_composer_drafts_v1')).toHaveLength(1);
    expect(clone.mock.calls.filter(([value]) => value && typeof value === 'object' && key in value)).toHaveLength(1);
    expect(useChatStore.getState().composerDraftsByContextKey).toBe(confirmed);
  });

  it('queues the active snapshot behind a pending replacement of the confirmed bytes', async () => {
    const { useChatStore } = await loadChatStore();
    useChatStore.setState({ composerDraftsByContextKey: {} });
    const save = useChatStore.getState().saveComposerDraftForContext;
    const key = 'context:Chat::none';
    const draft = { text: 'active', images: [], contextRefs: [] };
    save(key, draft);
    await drainComposerDraftWrites();
    const pending = saveComposerDraftsToStorage({ [key]: { ...draft, text: 'replacement' } });
    save(key, draft);
    expect(await pending).toBe(true);
    await drainComposerDraftWrites();
    expect(readComposerDraftsFromStorage()[key]).toEqual(draft);
  });

  it('retries identical composer saves after failure, including a retry already queued', async () => {
    const { useChatStore } = await loadChatStore();
    useChatStore.setState({ composerDraftsByContextKey: {} });
    const save = useChatStore.getState().saveComposerDraftForContext;
    const key = 'context:Chat::none';
    const draft = { text: 'retry', images: [], contextRefs: [] };
    const write = spyOn(localStorageMock, 'setItem');
    write.mockImplementationOnce(() => { throw new Error('quota'); });
    save(key, draft);
    await expect(drainComposerDraftWrites()).rejects.toThrow('not been saved');
    write.mockImplementationOnce(() => { throw new Error('quota'); });
    save(key, draft);
    save(key, draft);
    await drainComposerDraftWrites();
    expect(readComposerDraftsFromStorage()[key]).toEqual(draft);
    localStorageMock.clear();
    save(key, draft);
    await drainComposerDraftWrites();
    expect(readComposerDraftsFromStorage()[key]).toEqual(draft);
  });

  it('retries an empty composer save after a failed removal and skips confirmed removals', async () => {
    const { useChatStore } = await loadChatStore();
    useChatStore.setState({ composerDraftsByContextKey: {} });
    const save = useChatStore.getState().saveComposerDraftForContext;
    const key = 'context:Chat::none';
    const empty = { text: '', images: [], contextRefs: [] };
    save(key, { ...empty, text: 'discard me' });
    await drainComposerDraftWrites();
    spyOn(localStorageMock, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
    save(key, empty);
    await expect(drainComposerDraftWrites()).rejects.toThrow('not been saved');
    expect(useChatStore.getState().getComposerDraftForContext(key)).toBeNull();
    expect(readComposerDraftsFromStorage()[key]?.text).toBe('discard me');

    save(key, empty);
    await drainComposerDraftWrites();
    expect(readComposerDraftsFromStorage()[key]).toBeUndefined();
    const clone = spyOn(globalThis, 'structuredClone');
    save(key, empty);
    await drainComposerDraftWrites();
    expect(clone).not.toHaveBeenCalled();
  });

  it('promotes an unchanged older draft and persists image changes with identical text', async () => {
    const { useChatStore } = await loadChatStore();
    useChatStore.setState({ composerDraftsByContextKey: {} });
    const save = useChatStore.getState().saveComposerDraftForContext;
    const draft = { text: 'same', images: [], contextRefs: [] };
    save('context:a', draft);
    save('context:b', draft);
    await drainComposerDraftWrites();
    save('context:a', draft);
    await drainComposerDraftWrites();
    expect(Object.keys(useChatStore.getState().composerDraftsByContextKey)).toEqual(['context:b', 'context:a']);
    const image = { id: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', createdAt: '2026-01-01' };
    save('context:a', { ...draft, images: [image] });
    await drainComposerDraftWrites();
    expect(readComposerDraftsFromStorage()['context:a'].images).toEqual([image]);
    save('context:a', draft);
    await drainComposerDraftWrites();
    expect(readComposerDraftsFromStorage()['context:a']).toEqual(draft);
  });

  it('inspects ordinary composer drafts through their shared writer and preserves transient handoffs', async () => {
    appState.mode = 'Chat'; tauriAvailable = true;
    const conversation = { ...createConversation('composer-inspection'), scope_mode: 'Chat' as const };
    chatSnapshotConversations = [{ ...conversation, description: null, group_id: null, project_id: null }];
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({ conversations: [conversation], selectedConversationId: conversation.id }));
    const state = useChatStore.getState();
    state.saveComposerDraftForContext('context:Chat::none', { text: 'future chat', images: [], contextRefs: [] });
    await state.reconcileConversationAdmission(conversation.id);
    state.setComposerDraft(conversation.id, 'synthetic pending prompt');
    expect(state.consumeComposerDraft(conversation.id)).toBe('synthetic pending prompt');
    await expect(state.reconcileConversationAdmission(conversation.id)).rejects.toThrow('Browser intentions pending');
    expect(admissionInspections.at(-1)?.drafts).toEqual(['composer-draft']);
    state.acknowledgeComposerDraft(conversation.id);
    await expect(state.reconcileConversationAdmission(conversation.id)).rejects.toThrow('Browser intentions pending');
    state.clearComposerDraftForContext(`conversation:${conversation.id}`);
    await state.reconcileConversationAdmission(conversation.id);
    expect(admissionInspections.at(-1)?.drafts).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem('macro_chat_composer_drafts_v1')!)).toHaveProperty('context:Chat::none');
    for (const raw of ['{unknown', JSON.stringify({ [`conversation:${conversation.id}`]: { text: 'draft', images: [], contextRefs: [], future: true } })]) {
      window.localStorage.setItem('macro_chat_composer_drafts_v1', raw);
      const count = admissionInspections.length;
      await expect(state.reconcileConversationAdmission(conversation.id)).rejects.toThrow();
      expect(admissionInspections).toHaveLength(count);
      expect(window.localStorage.getItem('macro_chat_composer_drafts_v1')).toBe(raw);
    }
    expect(streamChatMock).not.toHaveBeenCalled();
    expect(sendChatNonStreamingMock).not.toHaveBeenCalled();
    expect(createMessageMock).not.toHaveBeenCalled();
  });

  it('keeps an identical durable partial copy after unknown completion without blocking an independent send at hydration', async () => {
    tauriAvailable = true;
    appState.mode = 'Chat';
    chatSnapshotConversations = [{ ...createChatSnapshotConversation('chat-conv', { message_count: 1, scope_mode: 'Chat' }), project_id: null, group_id: null }];
    chatSnapshotMessages = [{ id: 'assistant-1', conversation_id: 'chat-conv', role: 'assistant',
      content: 'Partial preserved', turn_id: 'turn-1', created_at: '2026-08-30T08:01:00.000Z' }];
    const copy = { id: 'assistant-1', turn_id: 'turn-1', task_id: '', conversation_id: 'chat-conv', role: 'assistant',
      content: 'Partial preserved', timestamp: '2026-08-30T08:01:00.000Z', tool_traces: [], persistence_state: 'failed' };
    window.localStorage.setItem('macro_chat_unsaved_assistant_responses_v1', JSON.stringify({ 'assistant-1': copy }));
    responseRecoveryError = 'chat_admission_response_outcome_unknown';
    const { useChatStore } = await loadChatStore();
    await useChatStore.getState().initializeCritical();
    await useChatStore.getState().selectConversation('chat-conv');
    const message = useChatStore.getState().getConversationMessages('chat-conv').find((m: ChatMessage) => m.id === 'assistant-1');
    expect(message?.content).toBe('Partial preserved');
    expect(message?.persistence_state).toBeUndefined();
    expect(window.localStorage.getItem('macro_chat_unsaved_assistant_responses_v1')).toContain('Partial preserved');
    // The real store reaches its admission/transport ports; these ports remain
    // synthetic here. Native permission is independently covered by SQLite.
    await useChatStore.getState().sendMessage({ conversationId: 'chat-conv', content: 'Independent question' });
    expect(streamChatMock).toHaveBeenCalled();
    expect(window.localStorage.getItem('macro_chat_unsaved_assistant_responses_v1')).toContain('Partial preserved');
  });

  for (const delta of [
    { context_refs: [{ kind: 'file', id: 'unique-source', title: 'Unique source', path: '/synthetic/source' }] },
    { turn_id: 'different-turn' },
    { content: 'Different preserved content' },
    { hidden_context: 'Different hidden context' },
    { tool_traces: [{ tool_call_id: 'call', tool_name: 'read', status: 'done' }] },
    { provider_input_items: [{ type: 'message', role: 'assistant', content: 'different' }] },
    { provider_turn_state: { providerId: 'synthetic', responseId: 'different' } },
    { generation_attempts: [{ id: 'different' }] },
    { completion_reason: 'interrupted' },
  ]) {
  it(`retains a differing recovery writer payload: ${Object.keys(delta)[0]}`, async () => {
    tauriAvailable = true;
    appState.mode = 'Chat';
    chatSnapshotConversations = [{ ...createChatSnapshotConversation('chat-conv', { message_count: 1, scope_mode: 'Chat' }), project_id: null, group_id: null }];
    chatSnapshotMessages = [{ id: 'assistant-1', conversation_id: 'chat-conv', role: 'assistant',
      content: 'Partial preserved', turn_id: 'turn-1', created_at: '2026-08-30T08:01:00.000Z' }];
    const copy = { id: 'assistant-1', turn_id: 'turn-1', task_id: '', conversation_id: 'chat-conv', role: 'assistant',
      content: 'Partial preserved', timestamp: '2026-08-30T08:01:00.000Z', tool_traces: [], persistence_state: 'failed', ...delta };
    window.localStorage.setItem('macro_chat_unsaved_assistant_responses_v1', JSON.stringify({ 'assistant-1': copy }));
    responseRecoveryError = 'chat_admission_response_outcome_unknown';
    const { useChatStore } = await loadChatStore();
    await useChatStore.getState().initializeCritical();
    await useChatStore.getState().selectConversation('chat-conv');
    const message = useChatStore.getState().getConversationMessages('chat-conv').find((m: ChatMessage) => m.id === 'assistant-1');
    expect(message).toMatchObject(delta);
    expect(message?.persistence_state).toBe('failed');
    expect(window.localStorage.getItem('macro_chat_unsaved_assistant_responses_v1')).toContain(JSON.stringify(Object.values(delta)[0]).replace(/^"|"$/g, ''));
    // The real store reaches its admission/transport ports; these ports remain
    // synthetic here. Native permission is independently covered by SQLite.
    await expect(useChatStore.getState().sendMessage({ conversationId: 'chat-conv', content: 'Independent question' })).rejects.toThrow();
    expect(streamChatMock).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('macro_chat_unsaved_assistant_responses_v1')).toContain('assistant-1');
  });

  }

  it('joins a real composer write before inspection and native browser retirement', async () => {
    appState.mode = 'Chat'; tauriAvailable = true;
    const conversation = { ...createConversation('composer-race'), scope_mode: 'Chat' as const };
    chatSnapshotConversations = [{ ...conversation, description: null, group_id: null, project_id: null }];
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({ conversations: [conversation], selectedConversationId: conversation.id }));
    const entered = createDeferred<void>(), release = createDeferred<void>();
    composerIntentGate = async () => { entered.resolve(); await release.promise; };
    useChatStore.getState().saveComposerDraftForContext(`conversation:${conversation.id}`, { text: 'pending', images: [], contextRefs: [] });
    await entered.promise;
    expect(window.localStorage.getItem('macro_chat_composer_drafts_v1')).toBeNull();
    const inspection = useChatStore.getState().reconcileConversationAdmission(conversation.id).catch((error: unknown) => error);
    await flushAsyncWork();
    expect(admissionInspections).toHaveLength(0);
    useChatStore.getState().stopSubscriptions();
    let drained = false;
    const retiring = useChatStore.getState().drainSubscriptions().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false); expect(retireComposerBrowserMock).not.toHaveBeenCalled();
    release.resolve(); await retiring;
    expect(String(await inspection)).toContain('not been saved');
    expect(window.localStorage.getItem('macro_chat_composer_drafts_v1')).toBeNull();
    expect(retireComposerBrowserMock).toHaveBeenCalledTimes(1);
    expect(composerAdmissions).toEqual([{ conversationId: conversation.id, mutation: 'retain' }]);
    expect(streamChatMock).not.toHaveBeenCalled();
    expect(sendChatNonStreamingMock).not.toHaveBeenCalled();
    composerIntentGate = undefined;
    useChatStore.getState().startSubscriptions();
    useChatStore.getState().saveComposerDraftForContext(`conversation:${conversation.id}`, { text: 'retry', images: [], contextRefs: [] });
    await expect(useChatStore.getState().reconcileConversationAdmission(conversation.id)).rejects.toThrow('Browser intentions pending');
    useChatStore.getState().discardComposerDraftForConversation(conversation.id);
    await useChatStore.getState().reconcileConversationAdmission(conversation.id);
  });

  it('retains automatic naming after a failed rename while metadata is pending', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const metadata = createDeferred<string>();
    const requested = createDeferred<void>();
    queueSendChatNonStreamingImplementation(async () => { requested.resolve(); return metadata.promise; });
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('audit-failed-late'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'audit-failed-late',
    }));
    await useChatStore.getState().sendMessage({ conversationId: 'audit-failed-late', content: 'Refresh checkout' });
    await requested.promise;
    renameConversationMock.mockImplementationOnce(async () => { throw new Error('rename failed'); });
    await expect(useChatStore.getState().renameConversation('audit-failed-late', 'Mon titre')).rejects.toThrow('rename failed');
    expect(appSettingValues.has('conversation-manual-title:audit-failed-late')).toBe(false);
    metadata.resolve(JSON.stringify({ title: 'Checkout refresh', description: 'Checkout changes.' }));
    await flushAsyncWork();
    const title = useChatStore.getState().conversations[0]?.title;
    expect(title).toBe('Checkout refresh');
    expect(updateConversationDetailsMock).toHaveBeenCalledTimes(1);
  });

  for (const renameSucceeds of [false, true]) {
    it(`settles a ${renameSucceeds ? 'successful' : 'failed'} rename before applying metadata returned during its write`, async () => {
      appState.mode = 'Chat';
      tauriAvailable = true;
      const metadata = createDeferred<string>();
      const requested = createDeferred<void>();
      const writing = createDeferred<void>();
      const release = createDeferred<void>();
      queueSendChatNonStreamingImplementation(async () => { requested.resolve(); return metadata.promise; });
      const { useChatStore } = await loadChatStore();
      useChatStore.setState(createIdleChatStoreState({
        conversations: [{ ...createConversation('overlapping-title'), scope_mode: 'Chat', title: 'New Conversation' }],
        selectedConversationId: 'overlapping-title',
      }));
      await useChatStore.getState().sendMessage({ conversationId: 'overlapping-title', content: 'Refresh checkout' });
      await requested.promise;
      renameConversationMock.mockImplementationOnce(async () => {
        writing.resolve();
        await release.promise;
        if (!renameSucceeds) throw new Error('rename failed');
      });
      const rename = useChatStore.getState().renameConversation('overlapping-title', 'Mon titre').catch((error: unknown) => error);
      await writing.promise;
      metadata.resolve(JSON.stringify({ title: 'Checkout refresh', description: 'Checkout changes.' }));
      await flushAsyncWork();
      expect(updateConversationDetailsMock).not.toHaveBeenCalled();
      release.resolve();
      const result = await rename;
      if (!renameSucceeds) expect(result).toBeInstanceOf(Error);
      await flushAsyncWork();
      expect(useChatStore.getState().conversations[0]?.title).toBe(renameSucceeds ? 'Mon titre' : 'Checkout refresh');
      expect(updateConversationDetailsMock).toHaveBeenCalledTimes(renameSucceeds ? 0 : 1);
    });
  }

  it('preserves a later successful rename after an earlier attempt fails during metadata generation', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const metadata = createDeferred<string>();
    const requested = createDeferred<void>();
    queueSendChatNonStreamingImplementation(async () => { requested.resolve(); return metadata.promise; });
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('retried-title'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'retried-title',
    }));
    await useChatStore.getState().sendMessage({ conversationId: 'retried-title', content: 'Refresh checkout' });
    await requested.promise;
    renameConversationMock.mockImplementationOnce(async () => { throw new Error('rename failed'); });
    await expect(useChatStore.getState().renameConversation('retried-title', 'Premier titre')).rejects.toThrow('rename failed');
    await useChatStore.getState().renameConversation('retried-title', 'Titre confirmé');
    metadata.resolve(JSON.stringify({ title: 'Checkout refresh', description: 'Checkout changes.' }));
    await flushAsyncWork();
    expect(useChatStore.getState().conversations[0]?.title).toBe('Titre confirmé');
    expect(updateConversationDetailsMock).not.toHaveBeenCalled();
  });

  it('waits for a failed pending rename before reading the manual-title marker for the first message', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const writing = createDeferred<void>();
    const release = createDeferred<void>();
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('pending-title'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'pending-title',
    }));
    renameConversationMock.mockImplementationOnce(async () => {
      writing.resolve();
      await release.promise;
      throw new Error('rename failed');
    });
    const rename = useChatStore.getState().renameConversation('pending-title', 'Mon titre').catch((error: unknown) => error);
    await writing.promise;
    expect(appSettingValues.has('conversation-manual-title:pending-title')).toBe(true);
    await useChatStore.getState().sendMessage({ conversationId: 'pending-title', content: 'Refresh checkout' });
    expect(sendChatNonStreamingMock).not.toHaveBeenCalled();
    release.resolve();
    expect(await rename).toBeInstanceOf(Error);
    await flushAsyncWork();
    expect(appSettingValues.has('conversation-manual-title:pending-title')).toBe(false);
    expect(useChatStore.getState().conversations[0]?.title).toBe('Checkout refresh');
    expect(updateConversationDetailsMock).toHaveBeenCalledTimes(1);
  });

  it('preserves a manual Chat title chosen before the first message', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('manual-chat'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'manual-chat',
    }));
    await useChatStore.getState().renameConversation('manual-chat', 'Journal été');
    await useChatStore.getState().sendMessage({ conversationId: 'manual-chat', content: 'QA_MARKDOWN' });
    await flushAsyncWork();
    expect(useChatStore.getState().conversations.find((c: Conversation) => c.id === 'manual-chat')?.title).toBe('Journal été');
    expect(updateConversationDetailsMock).not.toHaveBeenCalled();
    expect(sendChatNonStreamingMock).not.toHaveBeenCalled();
  });

  it('discards a late automatic Chat title after a manual rename', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const metadata = createDeferred<string>();
    const requested = createDeferred<void>();
    queueSendChatNonStreamingImplementation(async () => { requested.resolve(); return metadata.promise; });
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('late-title'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'late-title',
    }));
    await useChatStore.getState().sendMessage({ conversationId: 'late-title', content: 'Plan a release' });
    await requested.promise;
    await useChatStore.getState().renameConversation('late-title', 'Release choisie');
    metadata.resolve(JSON.stringify({ title: 'Automatic release', description: 'Release work.' }));
    await flushAsyncWork();
    expect(useChatStore.getState().conversations.find((c: Conversation) => c.id === 'late-title')?.title).toBe('Release choisie');
    expect(updateConversationDetailsMock).not.toHaveBeenCalled();
  });

  it('still generates an automatic Chat title when no manual title was chosen', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('auto-chat'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'auto-chat',
    }));
    await useChatStore.getState().sendMessage({ conversationId: 'auto-chat', content: 'Refresh checkout' });
    await flushAsyncWork();
    expect(useChatStore.getState().conversations.find((c: Conversation) => c.id === 'auto-chat')?.title).toBe('Checkout refresh');
    expect(updateConversationDetailsMock).toHaveBeenCalled();
  });

  it('preserves a default-looking manual title after reloading the store', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const first = await loadChatStore();
    first.useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('reloaded-title'), scope_mode: 'Chat', title: 'Journal' }],
      selectedConversationId: 'reloaded-title',
    }));
    await first.useChatStore.getState().renameConversation('reloaded-title', 'New Conversation');
    expect(appSettingValues.get('conversation-manual-title:reloaded-title')).toBe(JSON.stringify({ version: 1 }));
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('reloaded-title'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'reloaded-title',
    }));
    await useChatStore.getState().sendMessage({ conversationId: 'reloaded-title', content: 'Refresh checkout' });
    await flushAsyncWork();
    expect(useChatStore.getState().conversations[0]?.title).toBe('New Conversation');
    expect(sendChatNonStreamingMock).not.toHaveBeenCalled();
  });

  it('serializes a manual rename after an already admitted automatic title write', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    const writing = createDeferred<void>();
    const release = createDeferred<void>();
    updateConversationDetailsMock.mockImplementationOnce(async () => { writing.resolve(); await release.promise; });
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('writing-title'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'writing-title',
    }));
    await useChatStore.getState().sendMessage({ conversationId: 'writing-title', content: 'Refresh checkout' });
    await writing.promise;
    const rename = useChatStore.getState().renameConversation('writing-title', 'Mon choix final');
    await flushAsyncWork();
    expect(renameConversationMock).not.toHaveBeenCalled();
    release.resolve();
    await rename;
    await flushAsyncWork();
    expect(renameConversationMock).toHaveBeenCalledWith('writing-title', 'Mon choix final');
    expect(useChatStore.getState().conversations[0]?.title).toBe('Mon choix final');
  });

  it('keeps automatic naming available after a failed manual rename', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    renameConversationMock.mockImplementationOnce(async () => { throw new Error('rename failed'); });
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('failed-title'), scope_mode: 'Chat', title: 'New Conversation' }],
      selectedConversationId: 'failed-title',
    }));
    await expect(useChatStore.getState().renameConversation('failed-title', 'Mon titre')).rejects.toThrow('rename failed');
    expect(appSettingValues.has('conversation-manual-title:failed-title')).toBe(false);
    await useChatStore.getState().sendMessage({ conversationId: 'failed-title', content: 'Refresh checkout' });
    await flushAsyncWork();
    expect(useChatStore.getState().conversations[0]?.title).toBe('Checkout refresh');
  });

  it('keeps the title after an admitted global metadata failure without fallback', async () => {
    appState.mode = 'Chat';
    tauriAvailable = true;
    queueSendChatNonStreamingImplementation(async () => { throw new Error('provider unavailable'); });
    const { useChatStore } = await loadChatStore();
    useChatStore.setState(createIdleChatStoreState({
      conversations: [{ ...createConversation('localized-title'), scope_mode: 'Chat', title: 'Neues Gespräch' }],
      selectedConversationId: 'localized-title',
    }));
    await useChatStore.getState().sendMessage({ conversationId: 'localized-title', content: 'Refresh checkout' });
    await flushAsyncWork();
    expect(useChatStore.getState().conversations[0]?.title).toBe('Neues Gespräch');
    expect(updateConversationDetailsMock).not.toHaveBeenCalled();
    const request = sendChatNonStreamingMock.mock.calls[0]?.[0];
    expect(request?.providerAdmission.kind).toBe('globalChat');
    expect(request?.conversationId).toBe('localized-title');
    expect(request?.signal).toBeInstanceOf(AbortSignal);
  });

  it('associates a newly selected conversation with its resolved context', async () => {
    appState.mode = 'Chat';
    const { useChatStore } = await loadChatStore();
    useChatStore.setState({
      ...createIdleChatStoreState(),
      activeContextKey: 'Chat::none::none::none',
    });

    const conversation = await useChatStore.getState().createConversation('Journal', null, null);

    expect(useChatStore.getState().selectedConversationId).toBe(conversation.id);
    expect(useChatStore.getState().selectedConversationContextKey).toBe('Chat::none::none::none');
  });

  it('stops hydration before replay recovery or publication after a delayed snapshot', async () => {
    const { useChatStore } = await loadChatStore();
    tauriAvailable = true;
    let release!: () => void;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    getChatBootstrapSnapshotMock.mockImplementationOnce(async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      return { conversations: [], messages_by_conversation_id: {} };
    });
    const scope = createLifecycleScope();
    const loading = useChatStore.getState().initializeCritical(scope).catch((error: unknown) => error);
    await reading;
    const previousSettingsReads = dbGetAppSettingMock.mock.calls.length;
    scope.stop();
    release();
    expect((await loading).name).toBe('LifecycleStoppedError');
    expect(dbGetAppSettingMock.mock.calls.length).toBe(previousSettingsReads);
    expect(useChatStore.getState().hydrationStatus).toBe('hydrating');
  });

  it('owns subscriptions across stop and restart without aborting an admitted Chat turn', async () => {
    const { useChatStore } = await loadChatStore();
    const controller = new AbortController();
    useChatStore.setState({ conversationRuntimeById: {
      'owned-turn': { phase: 'streaming', sessionId: 'session', turnId: 'turn', assistantMessageId: 'assistant', abortController: controller, lastError: null },
    } });
    const first = useChatStore.getState().startSubscriptions();
    first();
    first();
    expect(controller.signal.aborted).toBe(false);
    expect(appStoreSubscribers.size).toBe(0);
    const second = useChatStore.getState().startSubscriptions();
    first();
    expect(appStoreSubscribers.size).toBe(1);
    second();
    await useChatStore.getState().drainSubscriptions();
    expect(appStoreSubscribers.size).toBe(0);
    expect(controller.signal.aborted).toBe(false);
  });

  it('remote model selection persists the native conversation without scanning providers', async () => {
    const { useChatStore } = await import('./useChatStore');
    const conversation=createConversation('remote-model');
    useChatStore.setState({conversations:[conversation],selectedConversationId:conversation.id});
    const beforeScan=providerState.scanModelsForProvider.mock.calls.length;
    const beforeLoad=providerState.loadProviderModels.mock.calls.length;
    const guard=mock(async()=>undefined);
    const reservation=reservePilotAction({conversationId:conversation.id});
    await useChatStore.getState().selectConversationAI(conversation.id,{providerId:'provider-1',modelId:'model-1',reasoningEffort:'high'},{beforeEffect:guard,pilotActionToken:reservation.token});
    expect(guard).toHaveBeenCalledTimes(1);
    expect(updateConversationAISelectionMock).toHaveBeenCalledWith({id:conversation.id,providerId:'provider-1',modelId:'model-1',reasoningEffort:'high'});
    expect(useChatStore.getState().conversations[0].reasoning_effort).toBe('high');
    expect(providerState.selectedReasoningEffort).toBe('high');
    expect(providerState.scanModelsForProvider.mock.calls.length).toBe(beforeScan);
    expect(providerState.loadProviderModels.mock.calls.length).toBe(beforeLoad);
    await expect(useChatStore.getState().selectConversationAI(conversation.id,{providerId:'provider-1',modelId:'missing',reasoningEffort:null},{beforeEffect:guard,pilotActionToken:reservation.token})).rejects.toThrow('validation_failed');
    expect(updateConversationAISelectionMock).toHaveBeenCalledTimes(1);
    reservation.release();
  });

  it('keeps rejected native preference writes observable and retryable in the chat harness', async () => {
    tauriAvailable = true;
    const prefs = await import('../services/preferences');
    await prefs.savePreference(prefs.PREF_KEYS.AI_CONTEXT_SELECTIONS, { version: 2, conversationSelections: {} });
    const saved = nativePreferenceSnapshot();
    const changed = mock(() => undefined);
    const failed = mock(() => undefined);
    const unsubscribe = prefs.subscribePreference(prefs.PREF_KEYS.AI_CONTEXT_SELECTIONS, changed);
    const unsubscribeErrors = prefs.subscribePreferencePersistenceErrors(failed);
    const next = { version: 2, conversationSelections: { 'synthetic-conversation': { providerId: 'provider-1', modelId: 'model-1' } } };
    try {
      stateSetValueMock.mockImplementationOnce(async () => { throw new Error('Synthetic state write refused'); });
      await expect(prefs.savePreference(prefs.PREF_KEYS.AI_CONTEXT_SELECTIONS, next)).rejects.toThrow('Synthetic state write refused');
      expect(nativePreferenceSnapshot()).toEqual(saved);
      expect(await prefs.loadPersistedPreference<unknown>(prefs.PREF_KEYS.AI_CONTEXT_SELECTIONS)).toEqual(saved.values.aiContextSelections);
      expect(changed).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledTimes(1);
      await prefs.savePreference(prefs.PREF_KEYS.AI_CONTEXT_SELECTIONS, next);
      expect(await prefs.loadPersistedPreference<unknown>(prefs.PREF_KEYS.AI_CONTEXT_SELECTIONS)).toEqual(next);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      unsubscribeErrors();
    }
  });

  it('propagates native preference read failures instead of inventing an empty saved state', async () => {
    tauriAvailable = true;
    const prefs = await import('../services/preferences');
    nativePreferenceValues = { aiContextSelections: { version: 2, conversationSelections: {} } };
    stateGetSnapshotMock.mockImplementationOnce(async () => { throw new Error('Synthetic state read refused'); });
    await expect(prefs.loadPersistedPreference<unknown>(prefs.PREF_KEYS.AI_CONTEXT_SELECTIONS)).rejects.toThrow('Synthetic state read refused');
    expect(stateSetValueMock).not.toHaveBeenCalled();
    expect(await prefs.loadPersistedPreference<unknown>(prefs.PREF_KEYS.AI_CONTEXT_SELECTIONS)).toEqual(nativePreferenceValues.aiContextSelections);
  });

  it('kills an active terminal_run when its conversation generation is stopped', async () => {
    const { useChatStore, onToolCall } = await startImplementToolConversation(
      'Lance les tests dans le terminal.',
    );
    terminalSessionsFromChat.set(
      'session-1',
      createTerminalSessionFromChatDto({
        sessionId: 'session-1',
        projectId: null,
      }),
    );
    const commandFinished = createDeferred<{
      id: string;
      command: string;
      timeout_ms: number | null;
      status: string;
      output: string;
      exit_code: null;
      timed_out: boolean;
      updated_at: string;
    }>();
    const commandStarted = createDeferred<void>();
    terminalRunCommandFromChatMock.mockImplementationOnce(
      async () => {
        commandStarted.resolve();
        return commandFinished.promise;
      },
    );
    terminalKillSessionFromChatMock.mockImplementationOnce(async () => {
      const commandResult = {
        id: 'session-1',
        command: 'bun test',
        timeout_ms: null,
        status: 'killed',
        output: '',
        exit_code: null,
        timed_out: false,
        updated_at: '2026-03-26T10:00:00.000Z',
      };
      commandFinished.resolve(commandResult);
      return {
        ...terminalSessionsFromChat.get('session-1')!,
        status: 'killed',
      };
    });

    const approvalReady = new Promise<void>(resolve => {
      const unsubscribe = useChatStore.subscribe((state: ReturnType<typeof import('./useChatStore').useChatStore.getState>) => {
        if (state.pendingToolApprovalByConversationId['implement-conv']?.toolCallId === 'terminal-run-cancelled') {
          unsubscribe();
          resolve();
        }
      });
    });
    const toolCall = onToolCall(
      'terminal_run',
      { session_id: 'session-1', command: 'bun test' },
      'terminal-run-cancelled',
    );
    await approvalReady;
    useChatStore
      .getState()
      .approvePendingToolApprovalForConversation('implement-conv');
    await commandStarted.promise;

    useChatStore.getState().stopConversationStream('implement-conv');
    await toolCall;

    expect(terminalKillSessionFromChatMock).toHaveBeenCalledWith(
      'session-1',
      expect.any(String),
    );
    expect(terminalRunCommandFromChatMock).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: expect.any(String) }),
    );
  });

  it('spills oversized tool output to a recoverable conversation artifact', async () => {
    const { onToolCall, callTool } = await startConnectedToolConversation(
      'Inspecte une très grosse sortie.',
    );
    const fullOutput = `BEGIN-${'x'.repeat(60_000)}-END`;
    callTool.mockImplementationOnce(
      async () => ({ content: fullOutput, isError: false }),
    );

    const preview = String(
      await onToolCall('mcp__project_docs__search', { query: 'needle' }, 'large-output-call'),
    );
    const artifactPath = preview.match(/^Full output: (tool-output:\/\/\S+)$/m)?.[1];
    const artifact = citationRecords.find(
      (citation) => citation.path === artifactPath,
    );

    expect(artifactPath).toBeTruthy();
    expect(artifact?.content).toBe(fullOutput);
    expect(artifact?.sizeBytes).toBe(new TextEncoder().encode(fullOutput).byteLength);
    expect(new TextEncoder().encode(preview).byteLength).toBeLessThan(50 * 1024);

    const firstPage = String(
      await onToolCall(
        'read_file',
        { file: artifactPath, raw: true, max_bytes: 10_000 },
        'read-large-output-1',
      ),
    );
    const cursor = firstPage.match(/^NEXT_CURSOR: (.+)$/m)?.[1];
    const firstContent = firstPage.match(
      /---BEGIN RAW CONTENT---\n([\s\S]*)\n---END RAW CONTENT---/,
    )?.[1];
    let recovered = firstContent ?? '';
    let nextCursor = cursor;
    let pageIndex = 2;
    while (nextCursor) {
      const page = String(
        await onToolCall(
          'read_file',
          {
            file: artifactPath,
            raw: true,
            max_bytes: 256_000,
            cursor: nextCursor,
          },
          `read-large-output-${pageIndex}`,
        ),
      );
      recovered += page.match(
        /---BEGIN RAW CONTENT---\n([\s\S]*)\n---END RAW CONTENT---/,
      )?.[1] ?? '';
      nextCursor = page.match(/^NEXT_CURSOR: (.+)$/m)?.[1];
      if (nextCursor === 'none') nextCursor = undefined;
      pageIndex += 1;
    }
    expect(recovered).toBe(fullOutput);
    expect(pageIndex).toBeGreaterThan(3);
  });

  it('does not publish a tool-output URI when durable artifact persistence fails', async () => {
    const { onToolCall, callTool } = await startConnectedToolConversation(
      'Inspecte une sortie dont la persistance échoue.',
    );
    const fullOutput = `BEGIN-${'x'.repeat(60_000)}-END`;
    callTool.mockImplementationOnce(
      async () => ({ content: fullOutput, isError: false }),
    );
    citationPersistenceError = new Error('injected citation persistence failure');

    const complete = allowChatToolInvocationJournal.complete;
    const markUnknown = allowChatToolInvocationJournal.markUnknown;
    let completions = 0, unknowns = 0;
    allowChatToolInvocationJournal.complete = async input => { completions++; return complete(input); };
    allowChatToolInvocationJournal.markUnknown = async input => { unknowns++; return markUnknown(input); };
    let result;
    try { result = await onToolCall('mcp__project_docs__search', { query: 'needle' }, 'failed-large-output'); }
    finally { allowChatToolInvocationJournal.complete = complete; allowChatToolInvocationJournal.markUnknown = markUnknown; }
    expect(result).toMatchObject({ errorKind: 'uncertain', isError: true });
    expect(completions).toBe(0);
    expect(unknowns).toBe(1);
    if (!result || typeof result !== 'object' || !('result' in result) || typeof result.result !== 'string') throw new Error('Expected structured result');
    const payload = JSON.parse(result.result);
    expect(payload).toMatchObject({ outcome: 'unknown', invocation: { callId: 'failed-large-output' },
      instruction: expect.stringContaining('Inspect') });
    const preview: string = payload.diagnostic;

    expect(preview).toContain('Full output unavailable');
    expect(preview).not.toContain('tool-output://');
    expect(citationRecords).toEqual([]);
    expect(new TextEncoder().encode(preview).byteLength).toBeLessThan(50 * 1024);
  });

  it('allocates distinct artifacts for oversized tool results without call ids', async () => {
    const { onToolCall, callTool } = await startConnectedToolConversation(
      'Inspecte deux grosses sorties internes.',
    );
    const oversizedOutput = async () => ({ content: `BEGIN-${'x'.repeat(60_000)}-END`, isError: false });
    callTool
      .mockImplementationOnce(oversizedOutput)
      .mockImplementationOnce(oversizedOutput);

    await onToolCall('mcp__project_docs__search', { query: 'first' }, undefined);
    await onToolCall('mcp__project_docs__search', { query: 'second' }, undefined);

    const paths = citationRecords
      .map((citation) => citation.path)
      .filter((path): path is string => path?.startsWith('tool-output://') ?? false);
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(2);
  });

  it('allocates a fresh artifact when the same tool call id is retried', async () => {
    const { onToolCall, callTool } = await startConnectedToolConversation(
      'Réessaie une grosse sortie avec le même identifiant.',
    );
    const firstOutput = `FIRST-${'a'.repeat(60_000)}-END`;
    const secondOutput = `SECOND-${'b'.repeat(60_000)}-END`;
    callTool
      .mockImplementationOnce(async () => ({ content: firstOutput, isError: false }))
      .mockImplementationOnce(async () => ({ content: secondOutput, isError: false }));

    const firstPreview = String(
      await onToolCall('mcp__project_docs__search', { query: 'first' }, 'retried-tool-call'),
    );
    const secondPreview = String(
      await onToolCall('mcp__project_docs__search', { query: 'second' }, 'retried-tool-call'),
    );
    const firstPath = firstPreview.match(/^Full output: (tool-output:\/\/\S+)$/m)?.[1];
    const secondPath = secondPreview.match(/^Full output: (tool-output:\/\/\S+)$/m)?.[1];

    expect(firstPath).toBeTruthy();
    expect(secondPath).toBeTruthy();
    expect(secondPath).not.toBe(firstPath);
    expect(citationRecords.find((citation) => citation.path === firstPath)?.content).toBe(
      firstOutput,
    );
    expect(citationRecords.find((citation) => citation.path === secondPath)?.content).toBe(
      secondOutput,
    );
    const recoveredSecond = String(
      await onToolCall(
        'read_file',
        { file: secondPath, raw: true, max_bytes: 256_000 },
        'read-retried-tool-call',
      ),
    );
    expect(recoveredSecond).toContain('SECOND-');
    expect(recoveredSecond).not.toContain('FIRST-');
  });

  it('persists oversized tool execution errors behind a recoverable bounded artifact', async () => {
    const { onToolCall, callTool } = await startConnectedToolConversation(
      'Inspecte une très grosse erreur.',
    );
    const fullErrorText = `BEGIN-${'y'.repeat(60_000)}-END`;
    const oversizedError = new Error(fullErrorText);
    callTool.mockImplementationOnce(
      (async () => {
        throw oversizedError;
      }),
    );

    const result = await onToolCall('mcp__project_docs__search', { query: 'needle' }, 'large-error-call');
    expect(result).toMatchObject({ errorKind: 'uncertain' });
    if (!result || typeof result !== 'object' || !('result' in result) || typeof result.result !== 'string') throw new Error('Expected structured result');
    const boundedMessage: string = JSON.parse(result.result).diagnostic;
    expect(boundedMessage.startsWith('Error executing tool')).toBe(false);
    expect(boundedMessage).toContain('BEGIN-');
    expect(boundedMessage.trim().endsWith('-END')).toBe(true);
    expect(new TextEncoder().encode(boundedMessage).byteLength).toBeLessThan(
      50 * 1024,
    );

    const artifactPath = boundedMessage.match(
      /^Full output: (tool-output:\/\/\S+)$/m,
    )?.[1];
    expect(artifactPath).toBeTruthy();
    const artifact = citationRecords.find(
      (citation) => citation.path === artifactPath,
    );
    expect(artifact?.content).toBe(fullErrorText);
    expect(artifact?.sizeBytes).toBe(
      new TextEncoder().encode(fullErrorText).byteLength,
    );

    let recovered = '';
    let nextCursor: string | undefined;
    let pageIndex = 1;
    while (pageIndex === 1 || nextCursor) {
      const page = String(
        await onToolCall(
          'read_file',
          {
            file: artifactPath,
            raw: true,
            max_bytes: pageIndex === 1 ? 10_000 : 256_000,
            cursor: pageIndex === 1 ? undefined : nextCursor,
          },
          `read-large-error-${pageIndex}`,
        ),
      );
      recovered += page.match(
        /---BEGIN RAW CONTENT---\n([\s\S]*)\n---END RAW CONTENT---/,
      )?.[1] ?? '';
      nextCursor = page.match(/^NEXT_CURSOR: (.+)$/m)?.[1];
      if (nextCursor === 'none') nextCursor = undefined;
      pageIndex += 1;
    }
    expect(recovered).toBe(fullErrorText);
  });

  it('does not announce an artifact URI when persisting an oversized tool error fails', async () => {
    const { onToolCall, callTool } = await startConnectedToolConversation(
      'Inspecte une grosse erreur dont la persistance échoue.',
    );
    const fullErrorText = `BEGIN-${'y'.repeat(60_000)}-END`;
    callTool.mockImplementationOnce(
      (async () => {
        throw new Error(fullErrorText);
      }),
    );
    citationPersistenceError = new Error('injected citation persistence failure');

    const result = await onToolCall('mcp__project_docs__search', { query: 'needle' }, 'failed-large-error');
    expect(result).toMatchObject({ errorKind: 'uncertain' });
    if (!result || typeof result !== 'object' || !('result' in result) || typeof result.result !== 'string') throw new Error('Expected structured result');
    const boundedMessage: string = JSON.parse(result.result).diagnostic;
    expect(boundedMessage).toContain('Full output unavailable');
    expect(boundedMessage).not.toContain('tool-output://');
    expect(citationRecords).toEqual([]);
    expect(new TextEncoder().encode(boundedMessage).byteLength).toBeLessThan(
      50 * 1024,
    );
  });

  it('retains small tool error diagnostics without creating an artifact', async () => {
    const { onToolCall, callTool } = await startConnectedToolConversation(
      'Inspecte une petite erreur.',
    );
    const smallError = new Error('tiny tool failure');
    callTool.mockImplementationOnce(
      (async () => {
        throw smallError;
      }),
    );

    const result = await onToolCall('mcp__project_docs__search', { query: 'needle' }, 'small-error-call');
    expect(result).toMatchObject({ errorKind: 'uncertain' });
    if (!result || typeof result !== 'object' || !('result' in result) || typeof result.result !== 'string') throw new Error('Expected structured result');
    expect(JSON.parse(result.result).diagnostic).toBe(smallError.message);
    expect(
      citationRecords.some((citation) =>
        citation.path?.startsWith('tool-output://') ?? false,
      ),
    ).toBe(false);
  });

  const createScopedMcpTurnConfiguration = (): ScopedTurnConfiguration => ({
    projectIds: ['project-1'],
    focusProjectId: 'project-1',
    riskLevel: 'automatic',
    maxTurns: 6,
    models: {},
    builtInTools: {},
    modeTools: {},
    allowedMcpServerIds: ['project_docs'],
    mcpServers: {
      project_docs: {
        enabled: true,
        name: 'Project docs',
        transport: { type: 'stdio', command: 'project-docs' },
      },
    },
  });

  it('injects project-scoped MCP tools absent from the global catalog and drops global selections', async () => {
    const { services } = await import('../services');
    const originalConnect = services.mcpRuntimeConnect;
    const originalRefreshCatalog = services.mcpRuntimeRefreshCatalog;
    services.mcpRuntimeConnect = mock(async (selector) => ({
      key: {
        serverId: selector.serverId,
        projectId: null,
        projectIds: selector.projectIds,
        configGeneration: 1,
      },
      status: 'ready' as const,
      updatedAt: '2026-08-24T00:00:00Z',
    }));
    services.mcpRuntimeRefreshCatalog = mock(async (key) => ({
      key,
      tools: [{
        id: 'mcp__project_docs__search',
        serverId: 'project_docs',
        name: 'search',
        enabled: true,
      }],
    }));
    providerState.selectedSupportsNativeToolCalling = () => true;
    appState.mode = 'Chat';
    toolsStoreState.getEnabledMCPToolIds = () => ['mcp__github__list_issues'];
    toolsStoreState.getEnabledMCPTools = () => [
      {
        id: 'mcp__github__list_issues',
        serverId: 'github',
        name: 'list_issues',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const scopedToolsStoreState = toolsStoreState as typeof toolsStoreState & {
      mcpServers?: MCPServer[];
    };
    scopedToolsStoreState.mcpServers = [];
    scopedTurnConfigurationForTest = createScopedMcpTurnConfiguration();

    try {
      const { useChatStore } = await loadChatStore();
      useChatStore.setState({
        conversations: [createConversation('chat-conv')],
        messages: [],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        isLoading: false,
        isStreaming: false,
        lastError: null,
        abortController: null,
        messageImagesByMessageId: {},
        composerContextRefs: [],
      });

      await useChatStore.getState().sendMessage({
        conversationId: 'chat-conv',
        content: 'Cherche dans la documentation du projet.',
      });

      const streamOptions = getLatestStreamOptions<{
        allowedToolIds: string[];
        mcpTools?: Array<{ id: string }>;
      }>();
      expect(streamOptions.allowedToolIds).toContain('mcp__project_docs__search');
      expect(streamOptions.allowedToolIds).not.toContain(
        'mcp__github__list_issues',
      );
      expect(streamOptions.mcpTools?.map((tool) => tool.id)).toEqual([
        'mcp__project_docs__search',
      ]);
    } finally {
      services.mcpRuntimeConnect = originalConnect;
      services.mcpRuntimeRefreshCatalog = originalRefreshCatalog;
      delete scopedToolsStoreState.mcpServers;
    }
  });

  registerConversationSelectionScenarios(useChatStoreScenarioContext);
  registerPortableHistoryProofScenarios(useChatStoreScenarioContext);
  registerPortableNormalizationScenarios(useChatStoreScenarioContext);
  registerArchitectLifecycleScenarios(useChatStoreScenarioContext);
  registerChatToolsAndSourcesScenarios(useChatStoreScenarioContext);
  registerImplementSelectionScenarios(useChatStoreScenarioContext);
  registerCompactionAndDiagnosticsScenarios(useChatStoreScenarioContext);
  registerQuestionnaireFlowScenarios(useChatStoreScenarioContext);
  registerQuestionnaireNavigationScenarios({
    createConversation,
    loadChatStore,
    setChatMode: () => {
      appState.mode = 'Chat';
    },
  });
  registerReplayAndEditingScenarios(useChatStoreScenarioContext);
  registerToolApprovalRecoveryScenarios(useChatStoreScenarioContext);
  it('Pilot native attachments preserve the saved turn, durable images and read_file context', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true;
    c.appState.mode = 'Chat';
    providerState.selectedSupportsNativeToolCalling = () => true;
    const { useChatStore: store } = await c.loadChatStore();
    const conversation = { ...c.createConversation('native-attachment-store'), scope_mode: 'Chat' as const,
      task_id: null, provider_id: 'provider-1', model_id: 'model-1', reasoning_effort: null };
    const filePath = 'attachment://native-file/fixture.txt';
    const saved: ChatMessage = { id: 'native-user-fixture', turn_id: 'native-turn-fixture',
      task_id: '', conversation_id: conversation.id, role: 'user', content: '',
      timestamp: '2026-10-12T00:00:00Z',
      context_refs: [{ id: 'native-file', kind: 'file', title: 'fixture.txt', path: filePath }] };
    const images = [
      { id: 'z-native-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID', createdAt: saved.timestamp },
      { id: 'a-native-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,BAUG', createdAt: saved.timestamp },
    ];
    citationRecords.push({ id: 'native-citation-fixture', type: 'file', scope: 'context',
      source: 'fixture.txt', title: 'fixture.txt', path: filePath, snippet: 'Synthetic native text',
      content: 'Synthetic native text available through read_file.', messageId: saved.id,
      conversationId: conversation.id, timestamp: saved.timestamp });
    store.setState(c.createIdleChatStoreState({ conversations: [conversation], messages: [],
      composerContextRefs: [{ id: 'unrelated-composer', kind: 'file', title: 'unrelated.txt', path: 'unrelated.txt' }] }));
    const reservation = reservePilotAction({ conversationId: conversation.id });
    let marked = false;
    let confirmed = false;
    const storage = window.localStorage, setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === 'macro_chat_message_images') throw new Error('synthetic quota for native image cache');
      setItem.call(storage, key, value);
    };
    try {
      const result = await store.getState().sendMessage({ conversationId: conversation.id, content: saved.content,
        contextRefs: saved.context_refs, images, submissionTurnId: saved.turn_id!, persistedUserMessage: saved,
        pilotTarget: { mode: 'Chat', actionToken: reservation.token, beforeEffect: async () => {},
          expectedModel: { providerId: 'provider-1', modelId: 'model-1', reasoningEffort: null },
          beforeAssistantPrepare: async () => { marked = true; },
          onAssistantStarted: async () => { confirmed = true; } } });
      await c.flushAsyncWork();
      expect(result).toMatchObject({ status: 'sent', turnId: saved.turn_id, userMessageId: saved.id });
      expect(c.createMessageMock.mock.calls.filter(call => call[1] === 'user')).toHaveLength(0);
      expect(store.getState().messages.filter((message: ChatMessage) => message.role === 'user').map((message: ChatMessage) => message.id)).toEqual([saved.id]);
      expect(marked).toBe(true);
      expect(confirmed).toBe(true);
      const local = await import('./chat/chatLocalSessionState');
      expect(store.getState().getMessageImages(saved.id)).toEqual(images);
      expect(local.loadMessageImagesFromStorage()[saved.id]).toBeUndefined();
      expect(c.citationRecords.filter(citation => citation.path === filePath)).toHaveLength(1);
      const options = c.getLatestStreamOptions<{
        messages: Array<{ role: string; content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
        fileToolContext: Array<{ path?: string; content?: string }>;
        onToolCall?: (name: string, args: Record<string, unknown>, id: string) => Promise<unknown>;
      }>();
      const user = options.messages.find(message => message.role === 'user');
      expect(Array.isArray(user?.content)).toBe(true);
      expect(Array.isArray(user?.content) && user.content.filter(part => part.type === 'image_url')).toEqual(
        images.map(image => ({ type: 'image_url', image_url: { url: image.dataUrl } })));
      expect(JSON.stringify(user?.content)).toContain(filePath);
      expect(JSON.stringify(user?.content)).not.toContain('unrelated.txt');
      expect(options.fileToolContext).toContainEqual(expect.objectContaining({ path: filePath, content: 'Synthetic native text available through read_file.' }));
      const read = await options.onToolCall?.('read_file', { file: filePath }, 'native-file-read-fixture');
      expect(String(read)).toContain('Synthetic native text available through read_file.');
    } finally { storage.setItem = setItem; reservation.release(); }
  });

  for (const ready of [false, true]) {
    it(`native image hydration reconstructs missing cache for a transcript, ready=${ready}`, async () => {
      const c = useChatStoreScenarioContext;
      c.tauriAvailable = true; c.appState.mode = 'Chat';
      const { useChatStore: store } = await c.loadChatStore();
      const conversation = { ...c.createConversation('native-image-restart'), scope_mode: 'Chat' as const, task_id: null, message_count: 1 };
      const message: ChatMessage = { id: 'native-image-user', conversation_id: conversation.id, task_id: '',
        role: 'user', content: '', turn_id: 'native-image-turn', timestamp: '2026-10-12T00:00:00Z' };
      const images = [
        { attachmentId: 'z-first', fileName: 'first.png', mimeType: 'image/png', readyDataURL: 'data:image/png;base64,AQID' },
        { attachmentId: 'a-second', fileName: 'second.png', mimeType: 'image/png', readyDataURL: 'data:image/png;base64,BAUG' },
      ];
      dbPilotMessageImagesMock.mockImplementation(async () => images);
      store.setState(c.createIdleChatStoreState({ conversations: [conversation], messages: [message],
        messageLoadStatusByConversationId: { [conversation.id]: ready ? 'ready' : 'idle' }, messageImagesByMessageId: {} }));
      const storage = window.localStorage, setItem = storage.setItem;
      storage.setItem = (key, value) => {
        if (key === 'macro_chat_message_images') throw new Error('synthetic native cache quota');
        setItem.call(storage, key, value);
      };
      try {
        await store.getState().ensureMessagesLoaded(conversation.id);
        expect(store.getState().getMessageImages(message.id)).toEqual(images.map(image => ({ id: image.attachmentId,
          mimeType: image.mimeType, dataUrl: image.readyDataURL, createdAt: message.timestamp })));
        await store.getState().ensureMessagesLoaded(conversation.id);
        expect(dbPilotMessageImagesMock).toHaveBeenCalledTimes(1);
        expect(c.createMessageMock).not.toHaveBeenCalled();
        expect(c.streamChatMock).not.toHaveBeenCalled();
      } finally { storage.setItem = setItem; }
      if (ready) {
        const ordinaryImages = [{ id: 'ordinary-after-native', mimeType: 'image/png', dataUrl: 'data:image/png;base64,BwgJ', createdAt: message.timestamp }];
        const result = await store.getState().sendMessage({ conversationId: conversation.id, content: 'Synthetic follow-up', images: ordinaryImages });
        await c.flushAsyncWork();
        expect(result.status).toBe('sent');
        if (result.status !== 'sent') throw new Error('Expected saved follow-up');
        const local = await import('./chat/chatLocalSessionState');
        expect(local.loadMessageImagesFromStorage()[result.userMessageId]).toEqual(ordinaryImages);
        expect(local.loadMessageImagesFromStorage()[message.id]).toBeUndefined();
        expect(store.getState().getMessageImages(message.id).map((image: { id: string }) => image.id)).toEqual(['z-first', 'a-second']);
      }
    });
  }

  it('skips absent replay markers and reads only discovered images on cold open and return', async () => {
    tauriAvailable = true;
    const { useChatStore: store } = await loadChatStore();
    chatSnapshotConversations = Array.from({ length: 20 }, (_, i) =>
      createChatSnapshotConversation(`cold-${i}`, { message_count: i ? 0 : 100, scope_mode: 'Chat' }));
    chatSnapshotMessages = Array.from({ length: 100 }, (_, i) => ({
      id: `row-${i}`, conversation_id: 'cold-0', role: 'user' as const,
      content: 'Synthetic', created_at: '2026-10-12T00:00:00Z',
    }));
    dbPilotImageMessageIdsMock.mockResolvedValueOnce(['row-12']);
    dbPilotMessageImagesMock.mockResolvedValueOnce([{
      attachmentId: 'image', fileName: 'fixture.png', mimeType: 'image/png', readyDataURL: 'data:image/png;base64,AQID',
    }]);
    await store.getState().initializeCritical();
    expect(dbGetAppSettingMock.mock.calls.filter(([key]) => key.startsWith('conversationReplayRecovery:'))).toEqual([]);
    await store.getState().ensureMessagesLoaded('cold-0');
    await store.getState().ensureMessagesLoaded('cold-0');
    expect(store.getState().getConversationMessages('cold-0')).toHaveLength(100);
    expect(dbPilotImageMessageIdsMock.mock.calls).toEqual([['cold-0']]);
    expect(dbPilotMessageImagesMock.mock.calls).toEqual([['row-12']]);
    expect(store.getState().getMessageImages('row-12')).toHaveLength(1);
  });

  it('uses individual reads for an older snapshot and a failed image lookup', async () => {
    tauriAvailable = true;
    const { useChatStore: store } = await loadChatStore();
    chatSnapshotConversations = [createChatSnapshotConversation('legacy', { message_count: 2, scope_mode: 'Chat' })];
    chatSnapshotMessages = ['first', 'second'].map(id => ({
      id, conversation_id: 'legacy', role: 'user' as const,
      content: 'Synthetic', created_at: '2026-10-12T00:00:00Z',
    }));
    getChatBootstrapSnapshotMock.mockResolvedValueOnce({
      conversations: chatSnapshotConversations, messages_by_conversation_id: {},
    });
    dbPilotImageMessageIdsMock.mockRejectedValueOnce(new Error('Unavailable'));
    await store.getState().initializeCritical();
    expect(dbGetAppSettingMock).toHaveBeenCalledWith('conversationReplayRecovery:legacy');
    await store.getState().ensureMessagesLoaded('legacy');
    expect(dbPilotMessageImagesMock.mock.calls).toEqual([['second'], ['first']]);
  });

  for (const bootstrap of [false, true]) {
    it(`native image hydration restores a DB transcript without a local image cache, bootstrap=${bootstrap}`, async () => {
      const c = useChatStoreScenarioContext;
      c.tauriAvailable = true; c.appState.mode = 'Chat';
      const { useChatStore: store } = await c.loadChatStore();
      const conversation = { ...c.createConversation('native-db-images'), scope_mode: 'Chat' as const,
        task_id: null, message_count: 1 };
      c.chatSnapshotConversations = [{ ...conversation, description: null, group_id: null, project_id: null }];
      c.chatSnapshotMessages = [{ id: 'native-db-user', conversation_id: conversation.id, role: 'user', content: '', created_at: '2026-10-12T00:00:00Z' }];
      dbPilotMessageImagesMock.mockImplementation(async () => [{ attachmentId: 'native-db-image', fileName: 'fixture.png', mimeType: 'image/png', readyDataURL: 'data:image/png;base64,AQID' }]);
      if (bootstrap) await store.getState().initialize();
      else {
        store.setState(c.createIdleChatStoreState({ conversations: [conversation], messages: [], messageImagesByMessageId: {} }));
        await store.getState().ensureMessagesLoaded(conversation.id);
      }
      expect(store.getState().getMessageImages('native-db-user')).toEqual([{ id: 'native-db-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID', createdAt: '2026-10-12T00:00:00Z' }]);
      expect(store.getState().getConversationMessages(conversation.id).map((message: ChatMessage) => message.id)).toEqual(['native-db-user']);
      expect(c.createMessageMock).not.toHaveBeenCalled();
      expect(c.streamChatMock).not.toHaveBeenCalled();
    });
  }

  it('restores native images only for the selected conversation after a broad bootstrap', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true; c.appState.mode = 'Chat';
    const { useChatStore: store } = await c.loadChatStore();
    const conversations = Array.from({ length: 20 }, (_, index) => ({
      ...c.createConversation(`native-lazy-${index}`), scope_mode: 'Chat' as const, task_id: null, message_count: 1,
    }));
    c.chatSnapshotConversations = conversations.map(conversation => ({ ...conversation, description: null, group_id: null, project_id: null }));
    c.chatSnapshotMessages = conversations.map(conversation => ({ id: `${conversation.id}-user`, conversation_id: conversation.id,
      role: 'user' as const, content: '', created_at: '2026-10-12T00:00:00Z' }));
    getChatBootstrapSnapshotMock.mockImplementationOnce(async () => ({ conversations: c.chatSnapshotConversations,
      messages_by_conversation_id: Object.fromEntries(conversations.map(conversation => [conversation.id,
        c.chatSnapshotMessages.filter(message => message.conversation_id === conversation.id)])) }));
    await store.getState().initialize();
    const selected = store.getState().selectedConversationId;
    expect(selected).toBeTruthy();
    expect(dbPilotMessageImagesMock.mock.calls.map(call => call[0])).toEqual([`${selected}-user`]);
    const other = conversations.find(conversation => conversation.id !== selected)!;
    await store.getState().ensureMessagesLoaded(other.id);
    expect(dbPilotMessageImagesMock.mock.calls.map(call => call[0])).toEqual([`${selected}-user`, `${other.id}-user`]);
    expect(c.streamChatMock).not.toHaveBeenCalled();
  });

  it('reserves the maximum IPC representation before reads, evicts only native entries and rehydrates them', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true;
    const { useChatStore: store } = await c.loadChatStore();
    const conversations = Array.from({ length: 5 }, (_, index) => ({ ...c.createConversation(`native-budget-${index}`),
      scope_mode: 'Chat' as const, task_id: null, message_count: 1 }));
    const messages: ChatMessage[] = conversations.map(conversation => ({ id: `${conversation.id}-user`, conversation_id: conversation.id,
      task_id: '', role: 'user', content: '', timestamp: '2026-10-12T00:00:00Z' }));
    const legacy = [{ id: 'legacy-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID', createdAt: messages[0].timestamp }];
    // Synthetic strings only. Four bounded 2 MiB files form the 8 MiB native batch.
    const dataURL = 'data:image/png;base64,' + 'A'.repeat(4 * Math.ceil(2 * 1024 * 1024 / 3));
    const images = Array.from({ length: 4 }, (_, index) => ({ attachmentId: `budget-image-${index}`,
      fileName: 'fixture.png', mimeType: 'image/png', readyDataURL: dataURL }));
    const maximumRead = 2 * (4 * Math.ceil(8 * 1024 * 1024 / 3) + 10 * 512);
    store.setState(c.createIdleChatStoreState({ conversations, messages,
      messageLoadStatusByConversationId: Object.fromEntries(conversations.map(conversation => [conversation.id, 'ready'])),
      messageImagesByMessageId: { 'legacy-user': legacy } }));
    dbPilotMessageImagesMock.mockImplementation(async () => {
      const nativeBytes = Object.entries(store.getState().messageImagesByMessageId)
        .filter(([id]) => id !== 'legacy-user').reduce((total, [, entries]) => total +
          (entries as Array<{ dataUrl: string }>).reduce((size, image) => size + image.dataUrl.length * 2, 0), 0);
      expect(nativeBytes + maximumRead).toBeLessThanOrEqual(64 * 1024 * 1024);
      expect(store.getState().getMessageImages('legacy-user')).toBe(legacy);
      return images;
    });
    for (const conversation of conversations) await store.getState().ensureMessagesLoaded(conversation.id);
    expect(store.getState().getMessageImages(messages[0].id)).toEqual([]);
    expect(store.getState().getMessageImages(messages.at(-1)!.id)).toHaveLength(4);
    expect(store.getState().getMessageImages('legacy-user')).toBe(legacy);
    await store.getState().ensureMessagesLoaded(conversations[0].id);
    expect(dbPilotMessageImagesMock).toHaveBeenCalledTimes(6);
    expect(store.getState().getMessageImages(messages[0].id)).toHaveLength(4);
    expect(store.getState().getMessageImages('legacy-user')).toBe(legacy);
  });

  it('bounds native image count across conversations to 512 and reloads an evicted conversation', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true;
    const { useChatStore: store } = await c.loadChatStore();
    const conversations = Array.from({ length: 53 }, (_, index) => ({ ...c.createConversation(`native-count-${index}`), message_count: 1 }));
    const messages: ChatMessage[] = conversations.map(conversation => ({ id: `${conversation.id}-user`, conversation_id: conversation.id,
      task_id: '', role: 'user', content: '', timestamp: '2026-10-12T00:00:00Z' }));
    store.setState(c.createIdleChatStoreState({ conversations, messages,
      messageLoadStatusByConversationId: Object.fromEntries(conversations.map(conversation => [conversation.id, 'ready'])) }));
    dbPilotMessageImagesMock.mockImplementation(async () => Array.from({ length: 10 }, (_, index) => ({
      attachmentId: `count-image-${index}`, fileName: 'fixture.png', mimeType: 'image/png', readyDataURL: 'data:image/png;base64,AQID',
    })));
    for (const conversation of conversations) {
      await store.getState().ensureMessagesLoaded(conversation.id);
      const counts = Object.values(store.getState().messageImagesByMessageId).map(entries => (entries as unknown[]).length);
      expect(counts.reduce((total, count) => total + count, 0)).toBeLessThanOrEqual(512);
    }
    expect(store.getState().getMessageImages(messages[0].id)).toEqual([]);
    await store.getState().ensureMessagesLoaded(conversations[0].id);
    expect(store.getState().getMessageImages(messages[0].id)).toHaveLength(10);
    expect(dbPilotMessageImagesMock).toHaveBeenCalledTimes(54);
  });

  it('counts concurrent IPC reservations and releases them after a failed read', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true;
    const { useChatStore: store } = await c.loadChatStore();
    const conversations = Array.from({ length: 3 }, (_, index) => ({ ...c.createConversation(`native-concurrent-${index}`), message_count: 1 }));
    const messages: ChatMessage[] = conversations.map(conversation => ({ id: `${conversation.id}-user`, conversation_id: conversation.id,
      task_id: '', role: 'user', content: '', timestamp: '2026-10-12T00:00:00Z' }));
    store.setState(c.createIdleChatStoreState({ conversations, messages,
      messageLoadStatusByConversationId: Object.fromEntries(conversations.map(conversation => [conversation.id, 'ready'])) }));
    const reads = [createDeferred<Awaited<ReturnType<typeof dbPilotMessageImagesMock>>>(), createDeferred<Awaited<ReturnType<typeof dbPilotMessageImagesMock>>>()];
    dbPilotMessageImagesMock.mockImplementation(() => {
      const index = dbPilotMessageImagesMock.mock.calls.length - 1;
      return reads[index].promise.then(images => {
        if (index === 0) throw new Error('synthetic allocation/read failure');
        return images;
      });
    });
    const loads = conversations.map(conversation => store.getState().ensureMessagesLoaded(conversation.id));
    expect(dbPilotMessageImagesMock).toHaveBeenCalledTimes(2);
    reads[0].resolve([]);
    reads[1].resolve([]);
    await Promise.all(loads);
    dbPilotMessageImagesMock.mockImplementation(async () => []);
    await store.getState().ensureMessagesLoaded(conversations[2].id);
    expect(dbPilotMessageImagesMock).toHaveBeenCalledTimes(3);
  });

  it('rejects an oversized native representation without replacing legacy images', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true;
    const { useChatStore: store } = await c.loadChatStore();
    const conversation = { ...c.createConversation('native-oversized'), message_count: 1 };
    const message: ChatMessage = { id: 'native-oversized-user', conversation_id: conversation.id, task_id: '', role: 'user',
      content: '', timestamp: '2026-10-12T00:00:00Z' };
    const legacy = [{ id: 'legacy', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID', createdAt: message.timestamp }];
    store.setState(c.createIdleChatStoreState({ conversations: [conversation], messages: [message],
      messageLoadStatusByConversationId: { [conversation.id]: 'ready' }, messageImagesByMessageId: { [message.id]: legacy } }));
    const oversized = 'data:image/png;base64,' + 'A'.repeat(12 * 1024 * 1024);
    dbPilotMessageImagesMock.mockImplementation(async () => [{ attachmentId: 'oversized', fileName: 'fixture.png', mimeType: 'image/png', readyDataURL: oversized }]);
    await store.getState().ensureMessagesLoaded(conversation.id);
    expect(store.getState().getMessageImages(message.id)).toBe(legacy);
    expect(store.getState().getConversationMessages(conversation.id)).toEqual([message]);
    dbPilotMessageImagesMock.mockImplementation(async () => []);
    await store.getState().ensureMessagesLoaded(conversation.id);
    expect(dbPilotMessageImagesMock).toHaveBeenCalledTimes(2);
    expect(store.getState().getMessageImages(message.id)).toBe(legacy);
  });

  it('discards a native image read when its loading lifecycle stops and releases the reservation', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true; c.appState.mode = 'Chat';
    const { useChatStore: store } = await c.loadChatStore();
    const conversation = { ...c.createConversation('native-lifecycle'), scope_mode: 'Chat' as const, task_id: null, message_count: 1 };
    c.chatSnapshotConversations = [{ ...conversation, description: null, group_id: null, project_id: null }];
    c.chatSnapshotMessages = [{ id: 'native-lifecycle-user', conversation_id: conversation.id, role: 'user', content: '', created_at: '2026-10-12T00:00:00Z' }];
    const scope = createLifecycleScope();
    const started = createDeferred<void>();
    const pending = createDeferred<Awaited<ReturnType<typeof dbPilotMessageImagesMock>>>();
    dbPilotMessageImagesMock.mockImplementation(() => { started.resolve(); return pending.promise; });
    const initializing = store.getState().initialize(scope).then(() => null, (error: Error) => error.name);
    await started.promise;
    scope.stop();
    pending.resolve([{ attachmentId: 'retired-image', fileName: 'fixture.png', mimeType: 'image/png', readyDataURL: 'data:image/png;base64,AQID' }]);
    expect(await initializing).toBe('LifecycleStoppedError');
    expect(store.getState().getMessageImages('native-lifecycle-user')).toEqual([]);
    dbPilotMessageImagesMock.mockImplementation(async () => []);
    await store.getState().ensureMessagesLoaded(conversation.id);
    expect(dbPilotMessageImagesMock).toHaveBeenCalledTimes(2);
  });

  it('failed native image hydration preserves cached images and retries without transcript rollback', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true;
    const { useChatStore: store } = await c.loadChatStore();
    const conversation = { ...c.createConversation('native-image-retry'), message_count: 1 };
    const message: ChatMessage = { id: 'native-retry-user', conversation_id: conversation.id, task_id: '', role: 'user',
      content: 'Persisted', timestamp: '2026-10-12T00:00:00Z' };
    const cached = [{ id: 'ordinary-cached', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID', createdAt: message.timestamp }];
    store.setState(c.createIdleChatStoreState({ conversations: [conversation], messages: [message],
      messageLoadStatusByConversationId: { [conversation.id]: 'ready' }, messageImagesByMessageId: { [message.id]: cached } }));
    dbPilotMessageImagesMock.mockImplementation(async () => { throw new Error('synthetic native reader failure'); });
    await store.getState().ensureMessagesLoaded(conversation.id);
    expect(store.getState().getMessageImages(message.id)).toEqual(cached);
    expect(store.getState().getConversationMessages(conversation.id)).toEqual([message]);
    expect(store.getState().messageLoadStatusByConversationId[conversation.id]).toBe('ready');
    dbPilotMessageImagesMock.mockImplementation(async () => []);
    await store.getState().ensureMessagesLoaded(conversation.id);
    expect(dbPilotMessageImagesMock).toHaveBeenCalledTimes(2);
    expect(store.getState().getMessageImages(message.id)).toEqual(cached);
  });

  for (const first of ['deletion', 'metadata']) {
    it(`keeps deleted conversations out of the list when ${first} resolves first`, async () => {
      tauriAvailable = true;
      const { useChatStore: store } = await loadChatStore();
      const conversations = ['removed', 'kept'].map(id => ({
        ...createConversation(id), scope_mode: 'Chat' as const, task_id: null,
      }));
      store.setState(createIdleChatStoreState({ conversations }));
      chatSnapshotConversations = conversations.map(c => createChatSnapshotConversation(c.id));
      const reading = createDeferred<void>();
      const metadata = createDeferred<void>();
      conversationMetadataMock.mockImplementationOnce(async () => {
        reading.resolve();
        await metadata.promise;
        return [];
      });
      const refresh = store.getState().refreshConversationMetadata();
      await reading.promise;
      const writing = createDeferred<void>();
      const persisted = createDeferred<undefined>();
      deleteConversationMock.mockImplementationOnce(() => {
        writing.resolve();
        return persisted.promise;
      });
      const deletion = store.getState().deleteConversation('removed');
      await writing.promise;
      if (first === 'deletion') {
        persisted.resolve(undefined);
        await deletion;
        metadata.resolve();
      } else {
        metadata.resolve();
        await refresh;
        expect(store.getState().conversations.map((c: Conversation) => c.id)).toEqual(['removed', 'kept']);
        persisted.resolve(undefined);
      }
      await Promise.all([refresh, deletion]);
      expect(store.getState().conversations.map((c: Conversation) => c.id)).toEqual(['kept']);
    });
  }

  it('native image hydration ignores a result after conversation deletion', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true;
    const { useChatStore: store } = await c.loadChatStore();
    const conversation = { ...c.createConversation('native-image-deleted'), scope_mode: 'Chat' as const, task_id: null, message_count: 1 };
    const message: ChatMessage = { id: 'native-deleted-user', conversation_id: conversation.id, task_id: '', role: 'user',
      content: '', timestamp: '2026-10-12T00:00:00Z' };
    store.setState(c.createIdleChatStoreState({ conversations: [conversation], messages: [message],
      messageLoadStatusByConversationId: { [conversation.id]: 'ready' } }));
    const pending = createDeferred<Array<{ attachmentId: string; fileName: string; mimeType: string; readyDataURL: string }>>();
    dbPilotMessageImagesMock.mockImplementation(() => pending.promise);
    const loading = store.getState().ensureMessagesLoaded(conversation.id);
    await store.getState().deleteConversation(conversation.id);
    pending.resolve([{ attachmentId: 'deleted-image', fileName: 'fixture.png', mimeType: 'image/png', readyDataURL: 'data:image/png;base64,AQID' }]);
    await loading;
    expect(store.getState().getMessageImages(message.id)).toEqual([]);
    expect(store.getState().messages).toEqual([]);
  });

  it('ordinary image send retains the draft on quota failure and retries once after storage reconstruction', async () => {
    const c = useChatStoreScenarioContext;
    c.tauriAvailable = true; c.appState.mode = 'Chat';
    const { useChatStore: store } = await c.loadChatStore();
    const conversation = { ...c.createConversation('image-recovery'), scope_mode: 'Chat' as const, task_id: null };
    store.setState(c.createIdleChatStoreState({ conversations: [conversation], selectedConversationId: conversation.id }));
    const images = [{ id: 'synthetic-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID', createdAt: '2026-10-02T00:00:00Z' }];
    const local = await import('./chat/chatLocalSessionState');
    const accepted = mock((messageId: string) => {
      expect(local.loadMessageImagesFromStorage()[messageId]).toEqual(images);
      expect(store.getState().messages).toContainEqual(expect.objectContaining({ id: messageId, role: 'user' }));
    });
    const draft = { text: 'Inspect this diagram', images, contextRefs: [] };
    await local.saveComposerDraftsToStorage({ ['conversation:' + conversation.id]: draft });
    const storage = window.localStorage, setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === 'macro_chat_message_images') throw new Error('synthetic image quota');
      setItem.call(storage, key, value);
    };
    try {
      await expect(store.getState().sendMessage({ conversationId: conversation.id, content: draft.text, images, onUserMessagePublished: accepted }))
        .rejects.toMatchObject({ message: expect.stringContaining('images') });
    } finally { storage.setItem = setItem; }
    expect(c.streamChatMock).not.toHaveBeenCalled();
    expect(c.createMessageMock).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    const recovered = local.loadComposerDraftsFromStorage()['conversation:' + conversation.id];
    expect(recovered).toEqual(draft);
    store.setState(c.createIdleChatStoreState({ conversations: [conversation], selectedConversationId: conversation.id,
      messageImagesByMessageId: local.loadMessageImagesFromStorage() }));
    const result = await store.getState().sendMessage({ conversationId: conversation.id, content: recovered.text, images: recovered.images, onUserMessagePublished: accepted });
    await c.flushAsyncWork();
    expect(result.status).toBe('sent');
    expect(c.createMessageMock.mock.calls.filter(call => call[1] === 'user')).toHaveLength(1);
    expect(c.streamChatMock).toHaveBeenCalledTimes(1);
    if (result.status !== 'sent') throw new Error('Expected accepted message');
    expect(local.loadMessageImagesFromStorage()[result.userMessageId]).toEqual(images);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(accepted).toHaveBeenCalledWith(result.userMessageId);
    const options = c.getLatestStreamOptions<{ messages: Array<{ content: unknown }> }>();
    expect(options.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'))).toBe(true);
  });

  for (const stopAfterText of [false, true]) {
    it(`ordinary image send keeps durable attachments when storage fails after text, stop=${stopAfterText}`, async () => {
      const c = useChatStoreScenarioContext;
      c.tauriAvailable = true; c.appState.mode = 'Chat';
      const { useChatStore: store } = await c.loadChatStore();
      const conversation = { ...c.createConversation('late-image-quota'), scope_mode: 'Chat' as const, task_id: null };
      store.setState(c.createIdleChatStoreState({ conversations: [conversation], selectedConversationId: conversation.id }));
      const local = await import('./chat/chatLocalSessionState');
      const images = [{ id: 'synthetic-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID', createdAt: '2026-10-02T00:00:00Z' }];
      const storage = window.localStorage, setItem = storage.setItem;
      const original = c.createMessageMock.getMockImplementation()!;
      c.createMessageMock.mockImplementation(async (...args) => {
        const message = await original(...args);
        if (args[1] === 'user') {
          expect(local.loadMessageImagesFromStorage()[message.id]).toEqual(images);
          storage.setItem = (key, value) => {
            if (key === 'macro_chat_message_images') throw new Error('late synthetic quota');
            setItem.call(storage, key, value);
          };
          if (stopAfterText) store.getState().stopConversationStream(conversation.id);
        }
        return message;
      });
      try {
        const result = await store.getState().sendMessage({ conversationId: conversation.id, content: 'Inspect', images });
        await c.flushAsyncWork();
        expect(result.status).toBe('sent');
        expect(c.createMessageMock.mock.calls.filter(call => call[1] === 'user')).toHaveLength(1);
        expect(c.streamChatMock).toHaveBeenCalledTimes(stopAfterText ? 0 : 1);
        if (result.status !== 'sent') throw new Error('Expected accepted message');
        expect(local.loadMessageImagesFromStorage()[result.userMessageId]).toEqual(images);
        if (stopAfterText) expect(result.assistantMessageId).toBeNull();
      } finally {
        storage.setItem = setItem;
        c.createMessageMock.mockImplementation(original);
      }
    });
  }

  registerChatDirectionRecoveryScenarios(useChatStoreScenarioContext);
  registerQueuedSubmissionRecoveryScenarios(useChatStoreScenarioContext);
  registerSendRuntimeAndDeletionScenarios(useChatStoreScenarioContext);
});

registerComposerDraftQueueScenarios({ loadChatStore });
