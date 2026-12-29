import { createLifecycleScope } from '../services/lifecycleScope';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { CopilotStatusDto, DbAiModel, DbProviderModelInput } from '../services/tauriIpc';
import { __testables as catalogTestables } from '../services/modelContextCatalog';

let importCounter = 0;
let tauriAvailable = true;

type TauriEventHandler = (event: { payload: unknown }) => void;

const tauriEventHandlers = new Map<string, TauriEventHandler[]>();
const listenMock = mock(async (eventName: string, handler: TauriEventHandler) => {
  const handlers = tauriEventHandlers.get(eventName) ?? [];
  handlers.push(handler);
  tauriEventHandlers.set(eventName, handlers);

  return () => {
    const currentHandlers = tauriEventHandlers.get(eventName) ?? [];
    tauriEventHandlers.set(
      eventName,
      currentHandlers.filter((entry) => entry !== handler)
    );
  };
});

const emitTauriEvent = (eventName: string, payload: unknown) => {
  for (const handler of tauriEventHandlers.get(eventName) ?? []) {
    handler({ payload });
  }
};

const listProviderConfigsMock = mock(async () => [
  {
    id: 'provider-openai',
    name: 'OpenAI',
    provider_type: 'openai',
    base_url: 'https://api.openai.com/v1',
    api_key: null,
    has_stored_api_key: true,
    is_enabled: true,
    is_local: false,
    auth_status: null,
    auth_source: null,
    plan_type: null,
    account_label: null,
    token_expires_at: null,
    created_at: '2026-04-04T00:00:00.000Z',
    updated_at: '2026-04-04T00:00:00.000Z',
  },
]);

const revealProviderApiKeyMock = mock(async () => 'test-api-key');
const updateProviderConfigMock = mock(async (_params: {
  id: string;
  name?: string;
  providerType?: string;
  baseUrl?: string;
  apiKey?: string;
  isLocal?: boolean;
  isEnabled?: boolean;
}): Promise<void> => undefined);
const createProviderConfigMock = mock(async () => ({
  id: 'provider-created',
  name: 'Created Provider',
  provider_type: 'openai',
  base_url: 'https://api.openai.com/v1',
  api_key: null,
  has_stored_api_key: true,
  is_enabled: true,
  is_local: false,
  auth_status: null,
  auth_source: null,
  plan_type: null,
  account_label: null,
  token_expires_at: null,
  created_at: '2026-04-04T00:00:00.000Z',
  updated_at: '2026-04-04T00:00:00.000Z',
}));
const deleteProviderConfigMock = mock(async (_providerId: string) => undefined);
const getProviderSettingsMock = mock(async () => ({
  provider_id: 'provider-openai',
  filter_free_models: false,
  copilot_send_timeout_ms: 1_800_000,
}));
const updateProviderSettingsMock = mock(async (_params: {
  providerId: string;
  filterFreeModels?: boolean;
  copilotSendTimeoutMs?: number | null;
}): Promise<void> => undefined);
const listProviderModelsMock = mock(async (): Promise<DbAiModel[]> => []);
const deleteManualModelMock = mock(async (_params: { providerId: string; modelId: string }): Promise<DbAiModel[]> => []);
const upsertProviderModelsMock = mock(async (_params: {
  providerId: string; models: DbProviderModelInput[]; replaceDiscovered?: boolean;
}): Promise<DbAiModel[]> => []);
const setProviderModelEnabledMock = mock(async (_params: { providerId: string; modelId: string; enabled: boolean }): Promise<void> => undefined);
const setAllProviderModelsEnabledMock = mock(async (_params: { providerId: string; enabled: boolean }): Promise<void> => undefined);
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const aiDownloadCopilotRuntimeMock = mock(
  async (_params: { requestId: string; providerId?: string }) => undefined
);
const aiCancelCopilotRuntimeDownloadMock = mock(async () => undefined);
const aiCancelCopilotAuthMock = mock(async (_requestId: string) => undefined);
const aiGetCopilotStatusMock = mock(async (): Promise<CopilotStatusDto> => ({
  ok: false,
  runtime_source: 'none',
  runtime_status: 'missing',
  runtime_version: null,
  min_cli_version: '1.0.12',
  auth_status: 'error',
  auth_source: null,
  account_label: null,
  status_message: null,
  error_code: 'runtime_missing',
  error_message: 'GitHub Copilot runtime is not installed.',
}));
const aiSyncProviderModelsMock = mock(async () => []);
const aiDisconnectProviderAuthMock = mock(async (providerId: string) => ({
  id: providerId, name: 'ChatGPT', provider_type: 'chatgpt', base_url: 'https://chat.invalid',
  api_key: null, has_stored_api_key: false, is_enabled: true, is_local: false,
  auth_status: 'unauthenticated', auth_source: null, plan_type: null, account_label: null,
  token_expires_at: null, created_at: '', updated_at: '',
}));
const aiStartChatGptAuthMock = mock(async () => undefined);
const aiProvisionMacroAiMock = mock(async () => ({
  providerId: 'macro-ai',
  modelId: 'macro-ai',
  contextWindowTokens: 200_000,
  activatedNow: false,
}));
const fetchModelsFromProviderMock = mock(async () => ({
  success: true,
  models: [],
}));
const probeModelsEndpointMock = mock(async () => ({
  success: true,
  status: 'reachable',
  source: 'models_endpoint',
  message: 'Connected! Found 0 models.',
  models: [],
}));
const probeProviderReachabilityMock = mock(async () => ({
  success: true,
  message: 'Connected',
  status: 'reachable',
  source: 'models_endpoint',
  models: [],
}));

const flushAsyncWork = async (cycles = 4) => {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

const dbModel = (
  providerId: string,
  modelId: string,
  overrides: Record<string, unknown> = {}
) => ({
  id: `db-${providerId}-${modelId}`,
  provider_id: providerId,
  model_id: modelId,
  name: modelId,
  description: null,
  owned_by: null,
  pricing_prompt: null,
  pricing_completion: null,
  pricing_request: null,
  reasoning_efforts: null,
  default_reasoning_effort: null,
  context_window_tokens: null,
  input_limit_tokens: null,
  output_limit_tokens: null,
  context_window_source: null,
  context_limits_updated_at: null,
  is_enabled: true,
  is_manual: false,
  first_seen_at: '2026-05-18T00:00:00.000Z',
  last_seen_at: '2026-05-18T00:00:00.000Z',
  ...overrides,
});
const appStoreState = {
  mode: 'Chat' as const,
};
const useAppStoreMock = Object.assign(
  <TSelected = typeof appStoreState>(
    selector?: (state: typeof appStoreState) => TSelected
  ) => (selector ? selector(appStoreState) : (appStoreState as TSelected)),
  {
    getState: () => appStoreState,
    setState: (
      patch: Partial<typeof appStoreState> | ((state: typeof appStoreState) => Partial<typeof appStoreState>)
    ) => {
      Object.assign(appStoreState, typeof patch === 'function' ? patch(appStoreState) : patch);
    },
    subscribe: () => () => undefined,
  }
);
const actualTauriIpc = await import('../services/tauriIpc');
const { loadPreference: actualLoadPreference } = await import('../services/preferences');
const loadPreferenceMock = mock(
  async (key: string): Promise<unknown> => actualLoadPreference(key as any)
);
const savePreferenceMock = mock(async () => undefined);

const copilotProviderConfig = {
  id: 'copilot',
  name: 'GitHub Copilot',
  providerType: 'copilot',
  baseUrl: 'copilot://cli',
  hasStoredApiKey: false,
  apiKeyLoaded: false,
  isEnabled: true,
  isLocal: false,
  authStatus: 'login_required' as const,
  nativeToolCalling: true,
};

const copilotProvider = {
  id: 'copilot',
  name: 'GitHub Copilot',
  status: 'offline' as const,
  baseUrl: 'copilot://cli',
  isLocal: false,
  isEnabled: true,
  nativeToolCalling: true,
};

const makeCopilotStatus = (overrides: Partial<CopilotStatusDto> = {}): CopilotStatusDto => ({
  ok: false,
  runtime_source: 'none',
  runtime_status: 'missing',
  runtime_version: null,
  min_cli_version: '1.0.12',
  auth_status: 'error',
  auth_source: null,
  account_label: null,
  status_message: null,
  error_code: 'runtime_missing',
  error_message: 'GitHub Copilot runtime is not installed.',
  ...overrides,
});

const loadProviderStore = async () => {
  const actualPreferences = await import(
    `../services/preferences.ts?provider-store-preferences-test=${importCounter + 1}`
  );

  mock.module('@tauri-apps/api/event', () => ({
    listen: listenMock,
  }));
  mock.module('../services/tauriIpc', () => ({
    ...actualTauriIpc,
    isTauriAvailable: () => tauriAvailable,
    listProviderConfigs: listProviderConfigsMock,
    revealProviderApiKey: revealProviderApiKeyMock,
    updateProviderConfig: updateProviderConfigMock,
    createProviderConfig: createProviderConfigMock,
    deleteProviderConfig: deleteProviderConfigMock,
    updateConversationDetails: mock(async () => undefined),
    createMessage: mock(async (conversationId: string, role: string, content: string) => ({
      id: `message-${conversationId}-${role}`,
      conversation_id: conversationId,
      role,
      content,
      timestamp: '2026-04-04T00:00:00.000Z',
    })),
    getProviderSettings: getProviderSettingsMock,
    updateProviderSettings: updateProviderSettingsMock,
    listProviderModels: listProviderModelsMock,
    deleteManualModel: deleteManualModelMock,
    upsertProviderModels: upsertProviderModelsMock,
    setProviderModelEnabled: setProviderModelEnabledMock,
    setAllProviderModelsEnabled: setAllProviderModelsEnabledMock,
    aiDownloadCopilotRuntime: aiDownloadCopilotRuntimeMock,
    aiCancelCopilotRuntimeDownload: aiCancelCopilotRuntimeDownloadMock,
    aiGetCopilotStatus: aiGetCopilotStatusMock,
    aiSyncProviderModels: aiSyncProviderModelsMock,
    aiStartChatGptAuth: aiStartChatGptAuthMock,
    aiCancelChatGptAuth: mock(async () => undefined),
    aiStartCopilotAuth: mock(async () => undefined),
    aiCancelCopilotAuth: aiCancelCopilotAuthMock,
    aiDisconnectProviderAuth: aiDisconnectProviderAuthMock,
    aiProvisionMacroAi: aiProvisionMacroAiMock,
    getChatSnapshot: mock(async () => ({ conversations: [], messages: [] })),
    listConversations: mock(async () => []),
    importMessages: mock(async () => []),
    deleteConversations: mock(async () => undefined),
    gitBranchList: mock(async () => ({ local: [], remote: [], current: null })),
  }));
  mock.module('../services/providerApi', () => ({
    fetchModelsFromProvider: fetchModelsFromProviderMock,
    probeModelsEndpoint: probeModelsEndpointMock,
    probeProviderReachability: probeProviderReachabilityMock,
  }));
mock.module('../services/aiConfig', () => ({
  loadAIConfigFile: async () => null,
  findProviderConfig: () => undefined,
  getProviderConfig: async () =>
    (globalThis as typeof globalThis & {
      __CHAT_COMPLETIONS_PROVIDER_CONFIG__?: { apiKey?: string; baseUrl?: string };
    }).__CHAT_COMPLETIONS_PROVIDER_CONFIG__ ?? {},
}));
  mock.module('../services/preferences', () => ({
    ...actualPreferences,
    loadPreference: loadPreferenceMock,
    savePreference: savePreferenceMock,
  }));
  mock.module('./useAppStore', () => ({
    useAppStore: useAppStoreMock,
  }));

  importCounter += 1;
  return import(`./useProviderStore.ts?provider-store-test=${importCounter}`);
};

describe('useProviderStore secret resolution', () => {
  for (const initialResponse of ['fresh', 'fallback']) {
    for (const selected of ['verified-model', 'manual-model']) {
      it(`keeps ${selected} through ${initialResponse} discovery, enrichment and the next fallback`, async () => {
        const { useProviderStore: store } = await loadProviderStore();
        const verified = dbModel('chatgpt', 'verified-model');
        const disabled = dbModel('chatgpt', 'disabled-model', { is_enabled: false });
        const manual = dbModel('chatgpt', 'manual-model', { id: 'config:manual', is_manual: true });
        const rows = new Map<string, DbAiModel>([[verified.model_id, verified], [disabled.model_id, disabled]]);
        const verifiedIds = new Set(rows.keys());
        const projectAvailable = () => {
          const valid = rows.size === verifiedIds.size && [...rows.keys()].every((id) => verifiedIds.has(id));
          return [...(valid ? rows.values() : []), manual];
        };
        catalogTestables.writeCachedCatalog({ fetchedAt: new Date().toISOString(), providers: {
          openai: { id: 'openai', models: {
            'verified-model': { id: 'verified-model', limit: { context: 128_000 } },
            'manual-model': { id: 'manual-model', limit: { context: 64_000 } },
          } },
        } });
        store.setState({
          providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', baseUrl: 'https://chat.invalid', authStatus: 'authenticated' }],
          modelsByProvider: {}, selectedProviderId: 'chatgpt', selectedModelId: selected,
          loadProviderConfigs: async () => undefined,
        });
        const sync = async () => {
          if ([...rows.keys()].some((id) => !verifiedIds.has(id))) throw { message: 'No verified catalog. Retry model sync.' };
          return [...rows.values()] as never[];
        };
        aiSyncProviderModelsMock.mockImplementationOnce(async () => {
          if (initialResponse === 'fresh') rows.set(verified.model_id, { ...verified });
          return sync();
        });
        // The mock deliberately retains the old permissive upsert semantics: an
        // accidental manual input would create a discovered row and break fallback.
        const upsert = async (params: { models: DbProviderModelInput[] }) => {
          for (const model of params.models) {
            const existing = rows.get(model.model_id) ?? dbModel('chatgpt', model.model_id);
            rows.set(model.model_id, { ...existing, ...model });
          }
          return projectAvailable();
        };
        upsertProviderModelsMock.mockImplementation(upsert);
        listProviderModelsMock.mockImplementationOnce(async () => projectAvailable());
        const result = await store.getState().scanModelsForProvider('chatgpt');
        expect(result.map((model: { id: string }) => model.id).sort()).toEqual(['disabled-model', 'manual-model', 'verified-model']);
        expect(result.find((model: { id: string }) => model.id === 'manual-model')).toMatchObject({ isManual: true, contextWindowTokens: 64_000 });
        expect(result.find((model: { id: string }) => model.id === 'disabled-model')).toMatchObject({ isEnabled: false });
        expect(store.getState().selectedModelId).toBe(selected);
        expect(upsertProviderModelsMock).toHaveBeenCalled();
        for (const [payload] of upsertProviderModelsMock.mock.calls) {
          expect(payload.models.map((model) => model.model_id)).toEqual(['verified-model']);
        }
        expect([...rows.keys()].sort()).toEqual(['disabled-model', 'verified-model']);
        expect(rows.get('verified-model')?.context_window_tokens).toBe(128_000);
        aiSyncProviderModelsMock.mockImplementationOnce(sync);
        listProviderModelsMock.mockImplementationOnce(async () => projectAvailable());
        const next = await store.getState().scanModelsForProvider('chatgpt');
        expect(next.map((model: { id: string }) => model.id).sort()).toEqual(result.map((model: { id: string }) => model.id).sort());
        expect(next.find((model: { id: string }) => model.id === 'manual-model')).toMatchObject({ isManual: true, contextWindowTokens: 64_000 });
        expect(next.find((model: { id: string }) => model.id === 'disabled-model')).toMatchObject({ isEnabled: false });
        expect(store.getState().selectedModelId).toBe(selected);
        expect(store.getState().lastError).toBeNull();
        expect(store.getState().providerReachabilityById.chatgpt?.status).toBe('reachable');
      });
    }
  }

  it('enriches loaded manual models without persisting them as discoveries', async () => {
    const { useProviderStore: store } = await loadProviderStore();
    catalogTestables.writeCachedCatalog({ fetchedAt: new Date().toISOString(), providers: { openai: {
      id: 'openai', models: {
        'verified-model': { id: 'verified-model', limit: { context: 128_000 } },
        'manual-model': { id: 'manual-model', limit: { context: 64_000 } },
      },
    } } });
    store.setState({
      providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', baseUrl: 'https://chat.invalid', authStatus: 'authenticated' }],
      selectedProviderId: 'chatgpt', selectedModelId: 'manual-model',
      modelsByProvider: { chatgpt: [
        { id: 'verified-model', name: 'Verified', provider_id: 'chatgpt', isEnabled: false },
        { id: 'manual-model', name: 'Manual', provider_id: 'chatgpt', isEnabled: true, isManual: true },
      ] },
    });
    await store.getState().refreshLoadedModelContextCatalog('chatgpt');
    expect(upsertProviderModelsMock).toHaveBeenCalledTimes(1);
    expect(upsertProviderModelsMock.mock.calls[0][0].models.map((model) => model.model_id)).toEqual(['verified-model']);
    expect(store.getState().modelsByProvider.chatgpt.find((model: { id: string }) => model.id === 'manual-model')).toMatchObject({ isManual: true, contextWindowTokens: 64_000 });
    expect(store.getState().selectedModelId).toBe('manual-model');
  });

  for (const failure of ['expired', 'missing', 'other-account', 'read-failure']) {
    it(`removes unavailable ChatGPT discovery after ${failure} rejection and preserves manual selection`, async () => {
      const { useProviderStore } = await loadProviderStore();
      const manual = dbModel('chatgpt', 'manual-model', { is_manual: true });
      const message = `No verified ChatGPT model catalog: ${failure}. Retry model sync.`;
      useProviderStore.setState({
        providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', baseUrl: 'https://chat.invalid', authStatus: 'authenticated' }],
        modelsByProvider: { chatgpt: [
          { id: 'old-model', name: 'Old', provider_id: 'chatgpt', isEnabled: true },
          { id: 'manual-model', name: 'Manual', provider_id: 'chatgpt', isEnabled: true, isManual: true },
        ] },
        selectedProviderId: 'chatgpt', selectedModelId: 'old-model',
        loadProviderConfigs: async () => undefined,
        refreshLoadedModelContextCatalog: async () => undefined,
      });
      if (failure === 'read-failure') {
        listProviderModelsMock.mockImplementationOnce(async () => { throw { message: 'Read unavailable' }; });
      } else {
        listProviderModelsMock.mockImplementationOnce(async () => [manual]);
      }
      aiSyncProviderModelsMock.mockImplementationOnce(async () => { throw { message }; });
      await expect(useProviderStore.getState().scanModelsForProvider('chatgpt')).rejects.toThrow(message);
      expect(useProviderStore.getState().modelsByProvider.chatgpt.map((model: { id: string }) => model.id)).toEqual(['manual-model']);
      expect(useProviderStore.getState().selectedModelId).toBe('manual-model');
      expect(useProviderStore.getState().lastError).toBe(message);
      expect(useProviderStore.getState().providerReachabilityById.chatgpt?.status).toBe('unreachable');
      expect(upsertProviderModelsMock).not.toHaveBeenCalled();
    });
  }

  it('loads the available ChatGPT projection and preserves a manual choice through a valid fallback', async () => {
    const { useProviderStore } = await loadProviderStore();
    useProviderStore.setState({
      providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', baseUrl: 'https://chat.invalid', authStatus: 'authenticated' }],
      selectedProviderId: 'chatgpt', selectedModelId: 'unverified-model',
      refreshLoadedModelContextCatalog: async () => undefined,
    });
    const manual = dbModel('chatgpt', 'manual-model', { is_manual: true });
    listProviderModelsMock.mockImplementationOnce(async () => [manual]);
    await useProviderStore.getState().loadProviderModels('chatgpt');
    expect(useProviderStore.getState().selectedModelId).toBe('manual-model');
    expect(useProviderStore.getState().modelsByProvider.chatgpt.map((model: { id: string }) => model.id)).toEqual(['manual-model']);
    aiSyncProviderModelsMock.mockImplementationOnce(async () => [dbModel('chatgpt', 'verified-model')] as never[]);
    listProviderModelsMock.mockImplementationOnce(async () => [manual, dbModel('chatgpt', 'verified-model')]);
    const result = await useProviderStore.getState().scanModelsForProvider('chatgpt');
    expect(result.map((model: { id: string }) => model.id)).toContain('verified-model');
    expect(useProviderStore.getState().selectedModelId).toBe('manual-model');
  });

  it('returns local models while the context catalogue is still pending', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    useProviderStore.setState({ refreshLoadedModelContextCatalog: () => pending });
    listProviderModelsMock.mockImplementationOnce(async () => [
      dbModel('provider-openai', 'cached-model'),
    ]);
    try {
      const models = await useProviderStore.getState().loadProviderModels('provider-openai');
      expect(models.map((model: { id: string }) => model.id)).toEqual(['cached-model']);
      expect(useProviderStore.getState().isLoadingModels).toBe(false);
    } finally {
      release();
    }
  });

  it('preserves new transport model selection after an old catalog wait', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const catalog = mock(async (): Promise<void> => undefined);
    catalog.mockImplementationOnce(() => pending);
    useProviderStore.setState({
      selectedProviderId: 'provider-openai',
      selectedModelId: 'old-model',
      refreshLoadedModelContextCatalog: catalog,
    });
    listProviderModelsMock.mockImplementationOnce(async () => [
      dbModel('provider-openai', 'old-model'),
    ]);
    const old = useProviderStore.getState().loadProviderModels('provider-openai');
    await flushAsyncWork();
    expect(catalog).toHaveBeenCalledTimes(1);
    await useProviderStore.getState().updateProviderConfig('provider-openai', {
      baseUrl: 'https://replacement.invalid/v1',
    });
    listProviderModelsMock.mockImplementationOnce(async () => [
      dbModel('provider-openai', 'new-model'),
    ]);
    await useProviderStore.getState().loadProviderModels('provider-openai');
    useProviderStore.getState().selectModel('new-model');
    expect(useProviderStore.getState().selectedModelId).toBe('new-model');
    release();
    await old;
    expect(useProviderStore.getState().modelsByProvider['provider-openai']
      .map((model: { id: string }) => model.id)).toEqual(['new-model']);
    expect(useProviderStore.getState().selectedModelId).toBe('new-model');
  });

  it('does not load configs after a provision already admitted at stop', async () => {
    const { useProviderStore } = await loadProviderStore();
    const scope = createLifecycleScope();
    let release!: () => void;
    aiProvisionMacroAiMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { providerId: 'macro-ai', modelId: 'macro-ai', contextWindowTokens: 200_000, activatedNow: true };
    });
    const initializing = useProviderStore.getState().initialize(scope).catch((error: unknown) => error);
    scope.stop();
    release();
    expect((await initializing).name).toBe('LifecycleStoppedError');
    expect(listProviderConfigsMock).not.toHaveBeenCalled();
    expect(listProviderModelsMock).not.toHaveBeenCalled();
  });

  it('settles cancellation during listener acquisition and never launches late auth', async () => {
    const { useProviderStore } = await loadProviderStore();
    useProviderStore.setState({ providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', authStatus: 'unauthenticated' }] });
    const unlisten = mock(() => undefined);
    let completeAcquisition!: (release: () => void) => void;
    listenMock.mockImplementationOnce(() => new Promise((resolve) => { completeAcquisition = resolve; }));
    const auth = useProviderStore.getState().startChatGptAuth('chatgpt');
    await useProviderStore.getState().cancelChatGptAuth('chatgpt');
    await auth;
    completeAcquisition(unlisten);
    await flushAsyncWork();
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(aiStartChatGptAuthMock).not.toHaveBeenCalled();
    expect(useProviderStore.getState().authRequestIdsByProvider.chatgpt).toBeUndefined();
    expect([...tauriEventHandlers.values()].flat()).toHaveLength(0);
  });

  for (const method of ['startChatGptAuth', 'startCopilotAuth', 'startCopilotRuntimeDownload'] as const) {
    it(`releases partial and late listeners after acquisition failure: ${method}`, async () => {
      const { useProviderStore } = await loadProviderStore();
      const isChatGpt = method === 'startChatGptAuth';
      const providerId = isChatGpt ? 'chatgpt' : 'copilot';
      useProviderStore.setState({ providerConfigs: [{ ...copilotProviderConfig, id: providerId, providerType: providerId }] });
      const earlyRelease = mock(() => undefined);
      const lateRelease = mock(() => undefined);
      let completeAcquisition!: (release: () => void) => void;
      listenMock.mockImplementationOnce(async () => earlyRelease);
      listenMock.mockImplementationOnce(() => new Promise((resolve) => { completeAcquisition = resolve; }));
      listenMock.mockImplementationOnce(async () => { throw new Error('listener acquisition failed'); });
      const operation = useProviderStore.getState()[method](providerId).catch((error: unknown) => error);
      await flushAsyncWork();
      expect((await operation).message).toContain('listener acquisition failed');
      expect(earlyRelease).toHaveBeenCalledTimes(1);
      completeAcquisition(lateRelease);
      await flushAsyncWork();
      expect(lateRelease).toHaveBeenCalledTimes(1);
      expect(earlyRelease).toHaveBeenCalledTimes(1);
    });
  }

  beforeEach(() => {
    tauriAvailable = true;
    useAppStoreMock.setState({ mode: 'Chat' });
    loadPreferenceMock.mockClear();
    savePreferenceMock.mockClear();
    listProviderConfigsMock.mockClear();
    revealProviderApiKeyMock.mockClear();
    updateProviderConfigMock.mockClear();
    createProviderConfigMock.mockClear();
    deleteProviderConfigMock.mockClear();
    getProviderSettingsMock.mockClear();
    updateProviderSettingsMock.mockClear();
    listProviderModelsMock.mockClear();
    upsertProviderModelsMock.mockClear();
    setProviderModelEnabledMock.mockReset();
    setAllProviderModelsEnabledMock.mockReset();
    setProviderModelEnabledMock.mockImplementation(async () => undefined);
    setAllProviderModelsEnabledMock.mockImplementation(async () => undefined);
    listenMock.mockClear();
    aiDownloadCopilotRuntimeMock.mockClear();
    aiCancelCopilotRuntimeDownloadMock.mockClear();
    aiGetCopilotStatusMock.mockClear();
    aiSyncProviderModelsMock.mockClear();
    aiDisconnectProviderAuthMock.mockClear();
    aiProvisionMacroAiMock.mockClear();
    aiStartChatGptAuthMock.mockClear();
    aiDownloadCopilotRuntimeMock.mockImplementation(
      async (_params: { requestId: string; providerId?: string }) => undefined
    );
    aiCancelCopilotRuntimeDownloadMock.mockImplementation(async () => undefined);
    aiGetCopilotStatusMock.mockImplementation(async () => makeCopilotStatus());
    aiSyncProviderModelsMock.mockImplementation(async () => []);
    upsertProviderModelsMock.mockImplementation(async () => []);
    fetchModelsFromProviderMock.mockClear();
    probeModelsEndpointMock.mockClear();
    probeProviderReachabilityMock.mockClear();
    catalogTestables.reset();
    tauriEventHandlers.clear();
  });

  afterEach(() => {
    useAppStoreMock.setState({ mode: 'Chat' });
    mock.restore();
  });

  const setupModelPreferences = async () => {
    const { useProviderStore: store } = await loadProviderStore();
    await store.getState().loadProviderConfigs();
    store.setState({
      modelsByProvider: {
        'provider-openai': [
          { id: 'model-a', name: 'A', provider_id: 'provider-openai', isEnabled: true,
            reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
          { id: 'model-b', name: 'B', provider_id: 'provider-openai', isEnabled: true,
            reasoningEfforts: ['low'], defaultReasoningEffort: 'low' },
        ],
      },
      selectedProviderId: 'provider-openai', selectedModelId: 'model-a',
      selectedReasoningEffort: 'high',
      refreshLoadedModelContextCatalog: async () => undefined,
    });
    return store;
  };

  it('discards a catalogue snapshot that predates a manual model deletion', async () => {
    const store = await setupModelPreferences();
    const read = deferred<DbAiModel[]>();
    const surviving = dbModel('provider-openai', 'model-b');
    listProviderModelsMock.mockImplementationOnce(() => read.promise);
    const loading = store.getState().loadProviderModels('provider-openai');
    deleteManualModelMock.mockResolvedValueOnce([surviving]);
    await store.getState().deleteManualModel('provider-openai', 'model-a');
    read.resolve([dbModel('provider-openai', 'model-a'), surviving]);
    await loading;
    expect(store.getState().modelsByProvider['provider-openai'].map((model: { id: string }) => model.id)).toEqual(['model-b']);
    expect(store.getState().selectedModelId).toBe('model-b');
  });

  for (const all of [false, true]) {
    for (const during of [false, true]) {
      it(`keeps ${all ? 'bulk' : 'single'} preferences after a read started ${during ? 'during' : 'before'} persistence`, async () => {
        const store = await setupModelPreferences();
        const read = deferred<ReturnType<typeof dbModel>[]>();
        const write = deferred<void>();
        listProviderModelsMock.mockImplementationOnce(() => read.promise);
        (all ? setAllProviderModelsEnabledMock : setProviderModelEnabledMock)
          .mockImplementationOnce(() => write.promise);
        const mutate = () => all
          ? store.getState().setAllProviderModelsEnabled('provider-openai', false)
          : store.getState().setProviderModelEnabled('provider-openai', 'model-a', false);
        const mutation = during ? mutate() : null;
        await flushAsyncWork();
        const loading = store.getState().loadProviderModels('provider-openai');
        const pending = mutation ?? mutate();
        await flushAsyncWork();
        expect(store.getState().modelsByProvider['provider-openai'][0].isEnabled).toBe(true);
        write.resolve();
        await pending;
        read.resolve([dbModel('provider-openai', 'model-a'), dbModel('provider-openai', 'model-b')]);
        await loading;
        expect(store.getState().modelsByProvider['provider-openai'].map((m: { isEnabled: boolean }) => m.isEnabled))
          .toEqual(all ? [false, false] : [false, true]);
        expect(store.getState().selectedModelId).toBe(all ? null : 'model-b');
        expect(store.getState().selectedReasoningEffort).toBe(all ? null : 'low');
        expect(store.getState().isLoadingModels).toBe(false);
      });
    }

    it(`publishes ${all ? 'bulk' : 'single'} preferences and selection atomically`, async () => {
      const store = await setupModelPreferences();
      const invalid: string[] = [];
      const unsubscribe = store.subscribe((state: ReturnType<typeof store.getState>) => {
        if (state.selectedModelId && !state.modelsByProvider['provider-openai']
          .some((m: { id: string; isEnabled: boolean }) => m.id === state.selectedModelId && m.isEnabled)) {
          invalid.push(state.selectedModelId);
        }
      });
      if (all) await store.getState().setAllProviderModelsEnabled('provider-openai', false);
      else await store.getState().setProviderModelEnabled('provider-openai', 'model-a', false);
      unsubscribe();
      expect(invalid).toEqual([]);
    });
  }

  it('reports an endpoint failure even when cached models are available', async () => {
    const store = await setupModelPreferences();
    const cached = store.getState().modelsByProvider['provider-openai'];
    probeModelsEndpointMock.mockResolvedValueOnce({
      success: false, status: 'unreachable', source: 'models_endpoint', message: 'Unavailable', models: [],
    });
    const result = await store.getState().scanModelsForProviderWithResult('provider-openai');
    expect(result).toEqual({ status: 'error', message: 'Unavailable', fallback: cached });
    expect(store.getState().modelsByProvider['provider-openai']).toBe(cached);
  });

  it('discards a scan response started before a preference commit', async () => {
    const store = await setupModelPreferences();
    const probe = deferred<Awaited<ReturnType<typeof probeModelsEndpointMock>>>();
    probeModelsEndpointMock.mockImplementationOnce(() => probe.promise);
    const scan = store.getState().scanModelsForProviderWithResult('provider-openai');
    await flushAsyncWork();
    await store.getState().setProviderModelEnabled('provider-openai', 'model-a', false);
    probe.resolve({ success: true, status: 'reachable', source: 'models_endpoint', message: '', models: [] });
    expect((await scan).status).toBe('cancelled');
    expect(upsertProviderModelsMock).not.toHaveBeenCalled();
    expect(store.getState().providerReachabilityById['provider-openai']?.status).not.toBe('checking');
    expect(store.getState().connectionStatus['provider-openai']).not.toBe('checking');
    expect(store.getState().modelsByProvider['provider-openai'][0].isEnabled).toBe(false);
    expect(store.getState().selectedModelId).toBe('model-b');
    expect(store.getState().selectedReasoningEffort).toBe('low');
  });

  for (const failure of [false, true]) {
    for (const newerCheck of [false, true]) {
      it(`finishes only an invalidated scan's checking state, failure=${failure}, newerCheck=${newerCheck}`, async () => {
        const store = await setupModelPreferences();
        store.getState().markProviderReachable('provider-openai');
        const previous = store.getState().providerReachabilityById['provider-openai'];
        const probe = deferred<Awaited<ReturnType<typeof probeModelsEndpointMock>>>();
        probeModelsEndpointMock.mockImplementationOnce(() => probe.promise);
        const scan = store.getState().scanModelsForProvider('provider-openai');
        await flushAsyncWork();
        const connectionProbe = deferred<Awaited<ReturnType<typeof probeProviderReachabilityMock>>>();
        if (newerCheck) probeProviderReachabilityMock.mockImplementationOnce(() => connectionProbe.promise);
        const connection = newerCheck ? store.getState().testConnection('provider-openai') : null;
        await flushAsyncWork();
        await store.getState().setAllProviderModelsEnabled('provider-openai', false);
        if (failure) probe.reject(new Error('Obsolete scan failure'));
        else probe.resolve({ success: true, status: 'reachable', source: 'models_endpoint', message: '', models: [] });
        await scan;
        if (newerCheck) {
          expect(store.getState().connectionStatus['provider-openai']).toBe('checking');
          connectionProbe.resolve({ success: true, message: 'Connected', status: 'reachable', source: 'models_endpoint', models: [] });
          await connection;
        } else {
          expect(store.getState().providerReachabilityById['provider-openai']).toEqual(previous);
        }
        expect(store.getState().connectionStatus['provider-openai']).toBe('online');
        expect(store.getState().providers.find((p: { id: string }) => p.id === 'provider-openai').status).toBe('online');
        expect(store.getState().lastError).not.toBe('Obsolete scan failure');
      });
    }
  }

  it('keeps the loading ownership of a fresh read when an invalidated read finishes', async () => {
    const store = await setupModelPreferences();
    const oldRead = deferred<ReturnType<typeof dbModel>[]>();
    const freshRead = deferred<ReturnType<typeof dbModel>[]>();
    listProviderModelsMock.mockImplementationOnce(() => oldRead.promise);
    const oldLoad = store.getState().loadProviderModels('provider-openai');
    await store.getState().setAllProviderModelsEnabled('provider-openai', false);
    expect(store.getState().isLoadingModels).toBe(false);
    listProviderModelsMock.mockImplementationOnce(() => freshRead.promise);
    const freshLoad = store.getState().loadProviderModels('provider-openai');
    oldRead.resolve([dbModel('provider-openai', 'model-a')]);
    await oldLoad;
    expect(store.getState().isLoadingModels).toBe(true);
    freshRead.resolve([dbModel('provider-openai', 'model-a', { is_enabled: false })]);
    await freshLoad;
    expect(store.getState().isLoadingModels).toBe(false);
    expect(store.getState().modelsByProvider['provider-openai'][0].isEnabled).toBe(false);
  });

  it('finishes a linked scan invalidated while queued behind a preference write', async () => {
    const store = await setupModelPreferences();
    store.setState({ providerConfigs: [{ ...copilotProviderConfig, id: 'provider-openai',
      providerType: 'chatgpt', authStatus: 'authenticated' }] });
    const write = deferred<void>();
    setAllProviderModelsEnabledMock.mockImplementationOnce(() => write.promise);
    const mutation = store.getState().setAllProviderModelsEnabled('provider-openai', false);
    await flushAsyncWork();
    const scan = store.getState().scanModelsForProvider('provider-openai');
    await flushAsyncWork();
    expect(aiSyncProviderModelsMock).not.toHaveBeenCalled();
    write.resolve();
    await Promise.all([mutation, scan]);
    expect(aiSyncProviderModelsMock).not.toHaveBeenCalled();
    expect(store.getState().connectionStatus['provider-openai']).not.toBe('checking');
    expect(store.getState().isLoadingModels).toBe(false);
    expect(store.getState().modelsByProvider['provider-openai'].every((m: { isEnabled: boolean }) => !m.isEnabled)).toBe(true);
  });

  it('keeps a preference selection when an older load resumes after catalog enrichment', async () => {
    const store = await setupModelPreferences();
    const catalog = deferred<void>();
    store.setState({ refreshLoadedModelContextCatalog: () => catalog.promise });
    listProviderModelsMock.mockImplementationOnce(async () => [dbModel('provider-openai', 'model-a')]);
    const load = store.getState().loadProviderModels('provider-openai');
    await flushAsyncWork();
    await store.getState().setAllProviderModelsEnabled('provider-openai', false);
    catalog.resolve();
    await load;
    expect(store.getState().selectedModelId).toBeNull();
    expect(store.getState().selectedReasoningEffort).toBeNull();
  });

  it('serializes preferences behind scan persistence and preserves the last accepted mutation', async () => {
    const store = await setupModelPreferences();
    const persisted = deferred<never[]>();
    upsertProviderModelsMock.mockImplementationOnce(() => persisted.promise);
    const scan = store.getState().scanModelsForProvider('provider-openai');
    await flushAsyncWork();
    expect(upsertProviderModelsMock).toHaveBeenCalledTimes(1);
    const first = store.getState().setAllProviderModelsEnabled('provider-openai', false);
    const second = store.getState().setProviderModelEnabled('provider-openai', 'model-a', true);
    await flushAsyncWork();
    expect(setAllProviderModelsEnabledMock).not.toHaveBeenCalled();
    expect(setProviderModelEnabledMock).not.toHaveBeenCalled();
    // The scan returns the existing catalog after its durable write.
    persisted.resolve([dbModel('provider-openai', 'model-a'), dbModel('provider-openai', 'model-b')] as never[]);
    await Promise.all([scan, first, second]);
    expect(store.getState().modelsByProvider['provider-openai'].map((m: { isEnabled: boolean }) => m.isEnabled))
      .toEqual([true, false]);
    expect(store.getState().selectedModelId).toBe('model-a');
  });

  it('keeps the selected model when enabling all models restores an earlier model', async () => {
    const store = await setupModelPreferences();
    await store.getState().setProviderModelEnabled('provider-openai', 'model-a', false);
    expect(store.getState().selectedModelId).toBe('model-b');

    await store.getState().setAllProviderModelsEnabled('provider-openai', true);
    expect(store.getState().modelsByProvider['provider-openai'][0].isEnabled).toBe(true);
    expect(store.getState().selectedModelId).toBe('model-b');
    expect(store.getState().selectedReasoningEffort).toBe('low');
  });

  it('keeps a model selected while enabling all models is pending', async () => {
    const store = await setupModelPreferences();
    const write = deferred<void>();
    setAllProviderModelsEnabledMock.mockImplementationOnce(() => write.promise);
    const mutation = store.getState().setAllProviderModelsEnabled('provider-openai', true);
    await flushAsyncWork();
    expect(setAllProviderModelsEnabledMock).toHaveBeenCalledTimes(1);
    store.getState().selectModel('model-b');
    write.resolve();
    await mutation;
    expect(store.getState().selectedModelId).toBe('model-b');
    expect(store.getState().selectedReasoningEffort).toBe('low');
  });

  it('propagates a failed preference write and lets a later mutation proceed', async () => {
    const store = await setupModelPreferences();
    const firstWrite = deferred<void>();
    setAllProviderModelsEnabledMock.mockImplementationOnce(() => firstWrite.promise);
    const failure = store.getState().setAllProviderModelsEnabled('provider-openai', false)
      .then(() => null, (error: unknown) => error);
    const next = store.getState().setProviderModelEnabled('provider-openai', 'model-a', false);
    await flushAsyncWork();
    expect(setProviderModelEnabledMock).not.toHaveBeenCalled();
    expect(store.getState().selectedModelId).toBe('model-a');
    const error = new Error('Preference persistence failed');
    firstWrite.reject(error);
    expect(await failure).toBe(error);
    await next;
    expect(store.getState().modelsByProvider['provider-openai'].map((m: { isEnabled: boolean }) => m.isEnabled))
      .toEqual([false, true]);
    expect(store.getState().selectedModelId).toBe('model-b');
    expect(store.getState().selectedReasoningEffort).toBe('low');
  });

  for (const action of ['scanModelsForProvider', 'testConnection'] as const) {
    it(`stops ${action} before probing when lifecycle ends during lazy loading`, async () => {
      const store = await setupModelPreferences();
      store.setState({ providerConfigs: [{ ...store.getState().providerConfigs[0], isLocal: true }] });
      const scope = createLifecycleScope();
      const pending = store.getState()[action]('provider-openai', scope);
      const failure = pending.then(() => null, (error: unknown) => error);
      scope.stop();
      expect(await failure).toBeInstanceOf(Error);
      expect(probeModelsEndpointMock).not.toHaveBeenCalled();
      expect(probeProviderReachabilityMock).not.toHaveBeenCalled();
      expect(store.getState().isLoadingModels).toBe(false);
    });
  }

  it('keeps an in-flight connection check valid after a model preference changes', async () => {
    const store = await setupModelPreferences();
    const probe = deferred<Awaited<ReturnType<typeof probeProviderReachabilityMock>>>();
    probeProviderReachabilityMock.mockImplementationOnce(() => probe.promise);
    const connection = store.getState().testConnection('provider-openai');
    await flushAsyncWork();
    expect(probeProviderReachabilityMock).toHaveBeenCalledTimes(1);
    await store.getState().setProviderModelEnabled('provider-openai', 'model-a', false);
    probe.resolve({ success: true, message: 'Connected', status: 'reachable', source: 'models_endpoint', models: [] });
    expect((await connection).success).toBe(true);
    expect(store.getState().providerReachabilityById['provider-openai'].status).toBe('reachable');
  });

  it('preserves an accepted bulk preference when a later single write fails', async () => {
    const store = await setupModelPreferences();
    await store.getState().setAllProviderModelsEnabled('provider-openai', false);
    setProviderModelEnabledMock.mockImplementationOnce(async () => {
      throw new Error('Single preference rejected');
    });
    await expect(store.getState().setProviderModelEnabled('provider-openai', 'model-a', true))
      .rejects.toThrow('Single preference rejected');
    expect(store.getState().modelsByProvider['provider-openai'].every((m: { isEnabled: boolean }) => !m.isEnabled)).toBe(true);
    expect(store.getState().selectedModelId).toBeNull();
    expect(store.getState().selectedReasoningEffort).toBeNull();
  });

  it('discards a scan queued during a preference write', async () => {
    const store = await setupModelPreferences();
    const write = deferred<void>();
    setAllProviderModelsEnabledMock.mockImplementationOnce(() => write.promise);
    const mutation = store.getState().setAllProviderModelsEnabled('provider-openai', false);
    await flushAsyncWork();
    const scan = store.getState().scanModelsForProvider('provider-openai');
    await flushAsyncWork();
    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(1);
    expect(upsertProviderModelsMock).not.toHaveBeenCalled();
    write.resolve();
    await Promise.all([mutation, scan]);
    expect(upsertProviderModelsMock).not.toHaveBeenCalled();
    expect(store.getState().modelsByProvider['provider-openai'].every((m: { isEnabled: boolean }) => !m.isEnabled)).toBe(true);
    expect(store.getState().isLoadingModels).toBe(false);
  });

  it('orders a preference after linked model sync and protects selection from its delayed enrichment', async () => {
    const store = await setupModelPreferences();
    store.setState({ providerConfigs: [{ ...copilotProviderConfig, id: 'provider-openai',
      providerType: 'chatgpt', authStatus: 'authenticated' }] });
    const sync = deferred<never[]>();
    const catalog = deferred<void>();
    store.setState({ refreshLoadedModelContextCatalog: () => catalog.promise });
    aiSyncProviderModelsMock.mockImplementationOnce(() => sync.promise);
    listProviderModelsMock.mockImplementationOnce(async () => [dbModel('provider-openai', 'model-a')]);
    const scan = store.getState().scanModelsForProvider('provider-openai');
    await flushAsyncWork();
    const mutation = store.getState().setAllProviderModelsEnabled('provider-openai', false);
    await flushAsyncWork();
    expect(setAllProviderModelsEnabledMock).not.toHaveBeenCalled();
    sync.resolve([dbModel('provider-openai', 'model-a')] as never[]);
    await mutation;
    catalog.resolve();
    await scan;
    expect(store.getState().modelsByProvider['provider-openai'][0].isEnabled).toBe(false);
    expect(store.getState().selectedModelId).toBeNull();
    expect(store.getState().selectedReasoningEffort).toBeNull();
  });

  it('does not block a second provider behind a pending preference write', async () => {
    const store = await setupModelPreferences();
    const write = deferred<void>();
    setProviderModelEnabledMock.mockImplementationOnce(() => write.promise);
    store.setState({
      providerConfigs: [...store.getState().providerConfigs,
        { ...store.getState().providerConfigs[0], id: 'provider-other' }],
      modelsByProvider: { ...store.getState().modelsByProvider,
        'provider-other': [{ id: 'other-model', name: 'Other', provider_id: 'provider-other', isEnabled: true }] },
    });
    const first = store.getState().setProviderModelEnabled('provider-openai', 'model-a', false);
    await flushAsyncWork();
    await store.getState().setAllProviderModelsEnabled('provider-other', false);
    expect(setAllProviderModelsEnabledMock).toHaveBeenCalledWith({ providerId: 'provider-other', enabled: false });
    expect(store.getState().selectedModelId).toBe('model-a');
    expect(store.getState().selectedReasoningEffort).toBe('high');
    const read = deferred<ReturnType<typeof dbModel>[]>();
    listProviderModelsMock.mockImplementationOnce(() => read.promise);
    const loading = store.getState().loadProviderModels('provider-other');
    write.resolve();
    await first;
    expect(store.getState().isLoadingModels).toBe(true);
    read.resolve([dbModel('provider-other', 'other-model', { name: 'Fresh metadata', is_enabled: false })]);
    await loading;
    expect(store.getState().modelsByProvider['provider-other'][0]).toMatchObject({ name: 'Fresh metadata', isEnabled: false });
  });

  it('loads provider configs without revealing stored secrets', async () => {
    const providerStore = await loadProviderStore();

    providerStore.useProviderStore.setState({
      providerConfigs: [],
      providers: [],
      modelsByProvider: {},
      providerSettingsById: {},
      selectedProviderId: null,
      selectedModelId: null,
      isLoading: false,
      isLoadingModels: false,
      lastError: null,
      connectionStatus: {},
      providerReachabilityById: {},
      authErrorsByProvider: {},
      authRequestIdsByProvider: {},
      copilotStatusByProvider: {},
      copilotDownloadStateByProvider: {},
      copilotAuthStateByProvider: {},
    });

    await providerStore.useProviderStore.getState().loadProviderConfigs();

    expect(revealProviderApiKeyMock).not.toHaveBeenCalled();
    expect(providerStore.useProviderStore.getState().providerConfigs[0]).toMatchObject({
      id: 'provider-openai',
      hasStoredApiKey: true,
      apiKey: undefined,
      apiKeyLoaded: false,
    });
    expect(providerStore.useProviderStore.getState().providerReachabilityById['provider-openai']).toBeUndefined();
    expect(providerStore.useProviderStore.getState().connectionStatus['provider-openai']).toBeUndefined();
  });

  it('activates a provider when a stored API key exists even if legacy config disabled it', async () => {
    listProviderConfigsMock.mockImplementationOnce(async () => [
      {
        id: 'provider-openai',
        name: 'OpenAI',
        provider_type: 'openai',
        base_url: 'https://api.openai.com/v1',
        api_key: null,
        has_stored_api_key: true,
        is_enabled: false,
        is_local: false,
        auth_status: null,
        auth_source: null,
        plan_type: null,
        account_label: null,
        token_expires_at: null,
        created_at: '2026-04-04T00:00:00.000Z',
        updated_at: '2026-04-04T00:00:00.000Z',
      },
    ]);
    const providerStore = await loadProviderStore();

    await providerStore.useProviderStore.getState().loadProviderConfigs();

    expect(providerStore.useProviderStore.getState().providerConfigs[0]).toMatchObject({
      hasStoredApiKey: true,
      isEnabled: true,
    });
    expect(providerStore.providerHasCredentials(
      providerStore.useProviderStore.getState().providerConfigs[0]
    )).toBe(true);
  });

  it('reveals a stored key once and caches it for the session', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();

    const store = providerStore.useProviderStore.getState();
    await store.testConnection('provider-openai');
    await providerStore.useProviderStore.getState().testConnection('provider-openai');

    expect(revealProviderApiKeyMock).toHaveBeenCalledTimes(1);
    expect(probeProviderReachabilityMock).toHaveBeenCalledTimes(2);
    expect(providerStore.useProviderStore.getState().providerConfigs[0]).toMatchObject({
      hasStoredApiKey: true,
      apiKey: 'test-api-key',
      apiKeyLoaded: true,
    });
  });

  for (const replacement of ['synthetic-new-key', '']) {
    it(`rejects an obsolete key reveal after replacement with ${replacement || 'no key'}`, async () => {
      const { useProviderStore } = await loadProviderStore();
      await useProviderStore.getState().loadProviderConfigs();
      let release!: (key: string) => void;
      revealProviderApiKeyMock.mockImplementationOnce(() => new Promise<string>((resolve) => {
        release = resolve;
      }));
      const pending = useProviderStore.getState().resolveProviderApiKey('provider-openai');
      const rejected = pending.catch((error: unknown) => error);
      await useProviderStore.getState().updateProviderConfig('provider-openai', { apiKey: replacement });
      release('synthetic-old-key');
      expect(await rejected).toBeInstanceOf(Error);
      expect(String(await rejected)).toContain('configuration changed');
      expect(useProviderStore.getState().providerConfigs[0].apiKey).toBe(replacement || undefined);
      expect(await useProviderStore.getState().resolveProviderApiKey('provider-openai')).toBe(replacement || undefined);
    });
  }

  for (const updates of [{ baseUrl: 'https://new.invalid/v1' }, { providerType: 'custom' }]) {
    it(`discards a pending scan when transport changes: ${JSON.stringify(updates)}`, async () => {
      const { useProviderStore } = await loadProviderStore();
      await useProviderStore.getState().loadProviderConfigs();
      let release!: (value: never) => void;
      probeModelsEndpointMock.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
      const scan = useProviderStore.getState().scanModelsForProvider('provider-openai');
      await flushAsyncWork();
      let finishUpdate!: () => void;
      updateProviderConfigMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishUpdate = resolve; }));
      const update = useProviderStore.getState().updateProviderConfig('provider-openai', updates);
      await flushAsyncWork();
      release({ success: true, status: 'reachable', source: 'models_endpoint', message: 'ok', models: [{ id: 'old-model' }] } as never);
      await scan;
      expect(upsertProviderModelsMock).not.toHaveBeenCalled();
      finishUpdate();
      await update;
      expect(useProviderStore.getState().modelsByProvider['provider-openai'] ?? []).toEqual([]);
      expect(useProviderStore.getState().providerReachabilityById['provider-openai']?.status).not.toBe('reachable');
    });
  }

  it('orders an endpoint update after an in-flight catalog write and clears the old catalog', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    let releaseWrite!: (models: never[]) => void;
    upsertProviderModelsMock.mockImplementationOnce(() => new Promise<never[]>((resolve) => { releaseWrite = resolve; }));
    const scan = useProviderStore.getState().scanModelsForProvider('provider-openai');
    await flushAsyncWork();
    expect(upsertProviderModelsMock).toHaveBeenCalledTimes(1);
    const update = useProviderStore.getState().updateProviderConfig('provider-openai', { baseUrl: 'https://replacement.invalid/v1' });
    await flushAsyncWork();
    expect(updateProviderConfigMock).not.toHaveBeenCalled();
    releaseWrite([dbModel('provider-openai', 'obsolete-model')] as never[]);
    await Promise.all([scan, update]);
    expect(upsertProviderModelsMock).toHaveBeenLastCalledWith({ providerId: 'provider-openai', models: [], replaceDiscovered: true });
    expect(useProviderStore.getState().modelsByProvider['provider-openai']).toEqual([]);
    expect(useProviderStore.getState().providerConfigs[0].baseUrl).toBe('https://replacement.invalid/v1');
  });

  it('does not publish an old endpoint connection check after an URL update', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    let release!: (value: never) => void;
    probeProviderReachabilityMock.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const pending = useProviderStore.getState().testConnection('provider-openai');
    await flushAsyncWork();
    await useProviderStore.getState().updateProviderConfig('provider-openai', { baseUrl: 'https://replacement.invalid/v1' });
    release({ success: true, status: 'reachable', source: 'models_endpoint', message: 'ok', models: [] } as never);
    expect((await pending).success).toBe(false);
    expect(useProviderStore.getState().providerReachabilityById['provider-openai']?.status).not.toBe('reachable');
  });

  it('exposes an in-flight provider key rotation before the config snapshot changes', async () => {
    const { useProviderStore, isProviderTransportUnavailable } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    await useProviderStore.getState().resolveProviderApiKey('provider-openai');
    let finishUpdate!: () => void;
    updateProviderConfigMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishUpdate = resolve; }));
    const update = useProviderStore.getState().updateProviderConfig('provider-openai', { apiKey: 'replacement-key' });
    await flushAsyncWork();
    expect(useProviderStore.getState().providerConfigs[0].apiKey).toBe('test-api-key');
    expect(isProviderTransportUnavailable('provider-openai')).toBe(true);
    finishUpdate();
    await update;
    expect(isProviderTransportUnavailable('provider-openai')).toBe(false);
  });

  it('preserves a key loaded while provider configurations reload', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    const configs = await listProviderConfigsMock();
    let finishReload!: (value: typeof configs) => void;
    listProviderConfigsMock.mockImplementationOnce(() => new Promise((resolve) => { finishReload = resolve; }));
    const reload = useProviderStore.getState().loadProviderConfigs();
    expect(await useProviderStore.getState().resolveProviderApiKey('provider-openai')).toBe('test-api-key');
    finishReload(configs);
    await reload;
    expect(useProviderStore.getState().providerConfigs[0].apiKey).toBe('test-api-key');
  });

  it('keeps the catalog intact when saving the new endpoint fails', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    const oldModels = [{ id: 'retained-model', name: 'Retained', providerId: 'provider-openai', isEnabled: true }];
    useProviderStore.setState({ modelsByProvider: { 'provider-openai': oldModels } });
    updateProviderConfigMock.mockImplementationOnce(async () => { throw new Error('configuration write failed'); });
    await expect(useProviderStore.getState().updateProviderConfig('provider-openai', { baseUrl: 'https://new.invalid/v1' })).rejects.toThrow('configuration write failed');
    expect(upsertProviderModelsMock).not.toHaveBeenCalled();
    expect(useProviderStore.getState().modelsByProvider['provider-openai']).toEqual(oldModels);
  });

  it('restores the old endpoint if clearing its catalog fails', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    const original = useProviderStore.getState().providerConfigs[0];
    upsertProviderModelsMock.mockImplementationOnce(async () => { throw new Error('catalog write failed'); });
    await expect(useProviderStore.getState().updateProviderConfig('provider-openai', { baseUrl: 'https://new.invalid/v1' })).rejects.toThrow('catalog write failed');
    expect(updateProviderConfigMock).toHaveBeenCalledTimes(2);
    expect(updateProviderConfigMock).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: original.baseUrl, providerType: original.providerType }));
    expect(useProviderStore.getState().providerConfigs[0]).toEqual(original);
  });

  it('reloads provider configuration and clears selection when catalog compensation fails', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    const reload = mock(async () => undefined);
    useProviderStore.setState({ loadProviderConfigs: reload, selectedProviderId: 'provider-openai', selectedModelId: 'old-model' });
    updateProviderConfigMock.mockImplementationOnce(async () => undefined);
    updateProviderConfigMock.mockImplementationOnce(async () => { throw new Error('rollback failed'); });
    upsertProviderModelsMock.mockImplementationOnce(async () => { throw new Error('catalog failed'); });
    await expect(useProviderStore.getState().updateProviderConfig('provider-openai', { baseUrl: 'https://new.invalid/v1' })).rejects.toThrow('rollback failed');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(useProviderStore.getState().selectedModelId).toBeNull();
    expect(useProviderStore.getState().modelsByProvider['provider-openai']).toEqual([]);
    expect(useProviderStore.getState().lastError).toContain('catalog failed');
  });

  for (const failure of [false, true]) {
    it(`ignores a stale Copilot connection result, failure=${failure}`, async () => {
      const { useProviderStore } = await loadProviderStore();
      useProviderStore.setState({ providerConfigs: [copilotProviderConfig], providers: [copilotProvider] });
      let release!: () => void;
      aiGetCopilotStatusMock.mockImplementationOnce(() => new Promise((resolve, reject) => {
        release = () => failure ? reject(new Error('old status error')) : resolve(makeCopilotStatus({ ok: true, auth_status: 'connected' }));
      }));
      const check = useProviderStore.getState().testConnection('copilot');
      await flushAsyncWork();
      await useProviderStore.getState().updateProviderConfig('copilot', { providerType: 'custom', baseUrl: 'https://new.invalid/v1' });
      release();
      expect((await check).success).toBe(false);
      expect(useProviderStore.getState().copilotStatusByProvider.copilot).toBeUndefined();
      expect(useProviderStore.getState().providerReachabilityById.copilot?.status).not.toBe('reachable');
      expect(useProviderStore.getState().authErrorsByProvider.copilot).toBeUndefined();
    });
  }

  it('discards a linked scan error if configuration changes during metadata hydration', async () => {
    const { useProviderStore } = await loadProviderStore();
    let release!: () => void;
    useProviderStore.setState({
      providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', baseUrl: 'https://chat.invalid', authStatus: 'authenticated' }],
      loadProviderConfigs: () => new Promise<void>((resolve) => { release = resolve; }),
    });
    aiSyncProviderModelsMock.mockImplementationOnce(async () => { throw new Error('obsolete sync error'); });
    const scan = useProviderStore.getState().scanModelsForProvider('chatgpt');
    await flushAsyncWork();
    await useProviderStore.getState().updateProviderConfig('chatgpt', { providerType: 'custom', baseUrl: 'https://new.invalid/v1' });
    release();
    await scan;
    expect(useProviderStore.getState().providerReachabilityById.chatgpt?.status).not.toBe('unreachable');
    expect(useProviderStore.getState().lastError).not.toBe('obsolete sync error');
  });

  it('invalidates an in-flight linked scan before disconnect and drains its persistence', async () => {
    const { useProviderStore } = await loadProviderStore();
    useProviderStore.setState({
      providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', baseUrl: 'https://chat.invalid', authStatus: 'authenticated' }],
      loadProviderConfigs: async () => undefined,
    });
    let release!: (models: never[]) => void;
    aiSyncProviderModelsMock.mockImplementationOnce(() => new Promise<never[]>((resolve) => { release = resolve; }));
    const scan = useProviderStore.getState().scanModelsForProvider('chatgpt');
    await flushAsyncWork();
    const disconnect = useProviderStore.getState().disconnectProviderAuth('chatgpt');
    await flushAsyncWork();
    expect(aiDisconnectProviderAuthMock).not.toHaveBeenCalled();
    release([dbModel('chatgpt', 'obsolete-model')] as never[]);
    await Promise.all([scan, disconnect]);
    expect(aiDisconnectProviderAuthMock).toHaveBeenCalledTimes(1);
    expect(useProviderStore.getState().modelsByProvider.chatgpt).toEqual([]);
    expect(useProviderStore.getState().providerConfigs[0].authStatus).toBe('unauthenticated');
    expect(useProviderStore.getState().providerReachabilityById.chatgpt?.status).not.toBe('reachable');
  });

  for (const updates of [{ baseUrl: 'https://hydrated.invalid/v1' }, { providerType: 'custom' }, { apiKey: 'synthetic-new-key' }]) {
    for (const failure of [false, true]) {
      it(`discards stale model hydration after ${JSON.stringify(updates)}, failure=${failure}`, async () => {
        const { useProviderStore } = await loadProviderStore();
        await useProviderStore.getState().loadProviderConfigs();
        let release!: () => void;
        listProviderModelsMock.mockImplementationOnce(() => new Promise<never[]>((resolve, reject) => {
          release = () => failure ? reject(new Error('old hydration error')) : resolve([dbModel('provider-openai', 'old-model')] as never[]);
        }));
        const pending = useProviderStore.getState().loadProviderModels('provider-openai');
        await flushAsyncWork();
        await useProviderStore.getState().updateProviderConfig('provider-openai', updates);
        const writes = upsertProviderModelsMock.mock.calls.length;
        const currentModels = useProviderStore.getState().modelsByProvider['provider-openai'];
        release();
        await pending;
        await flushAsyncWork();
        expect(useProviderStore.getState().modelsByProvider['provider-openai']).toEqual(currentModels);
        expect(upsertProviderModelsMock).toHaveBeenCalledTimes(writes);
        expect(useProviderStore.getState().lastError).not.toBe('old hydration error');
      });
    }
  }

  it('blocks uncertain provider operations until authoritative reload succeeds', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    const nativeConfig = (await listProviderConfigsMock())[0];
    updateProviderConfigMock.mockImplementationOnce(async () => undefined);
    updateProviderConfigMock.mockImplementationOnce(async () => { throw new Error('rollback failed'); });
    upsertProviderModelsMock.mockImplementationOnce(async () => { throw new Error('catalog failed'); });
    listProviderConfigsMock.mockImplementationOnce(async () => { throw new Error('reload failed'); });
    await expect(useProviderStore.getState().updateProviderConfig('provider-openai', { baseUrl: 'https://actual.invalid/v1' })).rejects.toThrow('reload failed');
    expect(await useProviderStore.getState().scanModelsForProvider('provider-openai')).toEqual([]);
    expect((await useProviderStore.getState().testConnection('provider-openai')).success).toBe(false);
    await expect(useProviderStore.getState().resolveProviderApiKey('provider-openai')).rejects.toThrow('configuration');
    expect(probeModelsEndpointMock).not.toHaveBeenCalled();
    expect(probeProviderReachabilityMock).not.toHaveBeenCalled();
    await expect(useProviderStore.getState().updateProviderConfig('provider-openai', { name: 'Retry' })).rejects.toThrow('Reload');
    listProviderConfigsMock.mockImplementationOnce(async () => [{ ...nativeConfig, base_url: 'https://actual.invalid/v1' }]);
    upsertProviderModelsMock.mockImplementationOnce(async () => { throw new Error('recovery catalog failed'); });
    await expect(useProviderStore.getState().loadProviderConfigs({ throwOnError: true })).rejects.toThrow('recovery catalog failed');
    expect((await useProviderStore.getState().testConnection('provider-openai')).success).toBe(false);
    listProviderConfigsMock.mockImplementationOnce(async () => [{ ...nativeConfig, base_url: 'https://actual.invalid/v1' }]);
    await useProviderStore.getState().loadProviderConfigs({ throwOnError: true });
    expect(upsertProviderModelsMock).toHaveBeenLastCalledWith({ providerId: 'provider-openai', models: [], replaceDiscovered: true });
    await useProviderStore.getState().testConnection('provider-openai');
    expect(probeProviderReachabilityMock).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://actual.invalid/v1' }));
  });

  it('keeps successful ChatGPT authentication when an older hydration returns', async () => {
    const { useProviderStore } = await loadProviderStore();
    const base = (await listProviderConfigsMock())[0];
    const linked = { ...base, id: 'chatgpt', provider_type: 'chatgpt', auth_status: 'authenticated' };
    useProviderStore.setState({ providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', authStatus: 'unauthenticated' }] });
    let release!: () => void;
    listProviderConfigsMock.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve([{ ...linked, auth_status: 'unauthenticated' }] as never[]);
    }));
    const oldLoad = useProviderStore.getState().loadProviderConfigs();
    const auth = useProviderStore.getState().startChatGptAuth('chatgpt');
    await flushAsyncWork();
    listProviderConfigsMock.mockImplementationOnce(async () => [linked] as never[]);
    emitTauriEvent('ai:auth-success', { request_id: useProviderStore.getState().authRequestIdsByProvider.chatgpt });
    await auth;
    release();
    await oldLoad;
    expect(useProviderStore.getState().providerConfigs.find((p: { id: string }) => p.id === 'chatgpt')?.authStatus).toBe('authenticated');
    expect(useProviderStore.getState().authErrorsByProvider.chatgpt).toBeUndefined();
  });

  for (const failure of [false, true]) {
    it(`ignores old Copilot status after authentication, failure=${failure}`, async () => {
      const { useProviderStore } = await loadProviderStore();
      useProviderStore.setState({ providerConfigs: [copilotProviderConfig], providers: [copilotProvider] });
      let release!: () => void;
      aiGetCopilotStatusMock.mockImplementationOnce(() => new Promise((resolve, reject) => {
        release = () => failure ? reject(new Error('old auth error')) : resolve(makeCopilotStatus({ auth_status: 'login_required' }));
      }));
      const oldCheck = useProviderStore.getState().testConnection('copilot');
      const auth = useProviderStore.getState().startCopilotAuth('copilot');
      await flushAsyncWork();
      aiGetCopilotStatusMock.mockImplementationOnce(async () => makeCopilotStatus({ ok: true, runtime_status: 'ready', auth_status: 'connected', error_code: null, error_message: null }));
      emitTauriEvent('ai:copilot-auth-complete', { request_id: useProviderStore.getState().copilotAuthStateByProvider.copilot?.requestId });
      await auth;
      release();
      await oldCheck;
      expect(useProviderStore.getState().providerConfigs[0].authStatus).toBe('connected');
      expect(useProviderStore.getState().providerReachabilityById.copilot.status).toBe('reachable');
      expect(useProviderStore.getState().authErrorsByProvider.copilot).toBeUndefined();
    });
  }

  it('does not publish a late ChatGPT auth completion after cancellation', async () => {
    const { useProviderStore } = await loadProviderStore();
    useProviderStore.setState({ providerConfigs: [{ ...copilotProviderConfig, id: 'chatgpt', providerType: 'chatgpt', authStatus: 'unauthenticated' }] });
    const auth = useProviderStore.getState().startChatGptAuth('chatgpt');
    await flushAsyncWork();
    const requestId = useProviderStore.getState().authRequestIdsByProvider.chatgpt;
    await useProviderStore.getState().cancelChatGptAuth('chatgpt');
    emitTauriEvent('ai:auth-success', { request_id: requestId });
    await auth;
    expect(useProviderStore.getState().providerConfigs[0].authStatus).toBe('unauthenticated');
    expect(listProviderConfigsMock).not.toHaveBeenCalled();
  });

  it('refreshes Copilot connection status even when native cancellation fails', async () => {
    const { useProviderStore } = await loadProviderStore();
    useProviderStore.setState({ providerConfigs: [copilotProviderConfig], providers: [copilotProvider] });
    const auth = useProviderStore.getState().startCopilotAuth('copilot');
    await flushAsyncWork();
    expect(useProviderStore.getState().connectionStatus.copilot).toBe('checking');
    aiCancelCopilotAuthMock.mockRejectedValueOnce(new Error('Cancellation unavailable'));
    await expect(useProviderStore.getState().cancelCopilotAuth('copilot')).rejects.toThrow('Cancellation unavailable');
    await auth;
    expect(useProviderStore.getState().copilotAuthStateByProvider.copilot).toBeUndefined();
    expect(useProviderStore.getState().connectionStatus.copilot).not.toBe('checking');
    expect(aiGetCopilotStatusMock).toHaveBeenCalled();
  });

  it('ignores a runtime download status captured before Copilot authentication', async () => {
    const { useProviderStore } = await loadProviderStore();
    useProviderStore.setState({ providerConfigs: [copilotProviderConfig], providers: [copilotProvider] });
    const download = useProviderStore.getState().startCopilotRuntimeDownload('copilot');
    await flushAsyncWork();
    const downloadId = useProviderStore.getState().copilotDownloadStateByProvider.copilot?.requestId;
    const auth = useProviderStore.getState().startCopilotAuth('copilot');
    await flushAsyncWork();
    aiGetCopilotStatusMock.mockImplementationOnce(async () => makeCopilotStatus({ ok: true, runtime_status: 'ready', auth_status: 'connected', error_code: null, error_message: null }));
    emitTauriEvent('ai:copilot-auth-complete', { request_id: useProviderStore.getState().copilotAuthStateByProvider.copilot?.requestId });
    await auth;
    emitTauriEvent('ai:copilot-download-complete', { request_id: downloadId, status: makeCopilotStatus({ auth_status: 'login_required' }) });
    await download;
    expect(useProviderStore.getState().providerConfigs[0].authStatus).toBe('connected');
    expect(useProviderStore.getState().providerReachabilityById.copilot.status).toBe('reachable');
  });

  it('keeps the latest configuration hydration and connection check', async () => {
    const { useProviderStore } = await loadProviderStore();
    const base = (await listProviderConfigsMock())[0];
    let releaseLoad!: () => void;
    listProviderConfigsMock.mockImplementationOnce(() => new Promise((resolve) => {
      releaseLoad = () => resolve([{ ...base, name: 'Old' }]);
    }));
    const oldLoad = useProviderStore.getState().loadProviderConfigs();
    listProviderConfigsMock.mockImplementationOnce(async () => [{ ...base, name: 'Current' }]);
    await useProviderStore.getState().loadProviderConfigs();
    releaseLoad();
    await oldLoad;
    expect(useProviderStore.getState().providerConfigs[0].name).toBe('Current');
    useProviderStore.setState({ providerConfigs: [copilotProviderConfig], providers: [copilotProvider] });
    let releaseCheck!: () => void;
    aiGetCopilotStatusMock.mockImplementationOnce(() => new Promise((resolve) => {
      releaseCheck = () => resolve(makeCopilotStatus());
    }));
    const oldCheck = useProviderStore.getState().testConnection('copilot');
    aiGetCopilotStatusMock.mockImplementationOnce(async () => makeCopilotStatus({ ok: true, runtime_status: 'ready', auth_status: 'connected', error_code: null, error_message: null }));
    await useProviderStore.getState().testConnection('copilot');
    releaseCheck();
    await oldCheck;
    expect(useProviderStore.getState().providerReachabilityById.copilot.status).toBe('reachable');
  });

  it('starts automatic refresh for a new transport and retains its in-flight ownership', async () => {
    const { useProviderStore } = await loadProviderStore();
    await useProviderStore.getState().loadProviderConfigs();
    const releases: (() => void)[] = [];
    for (let index = 0; index < 2; index += 1) {
      probeModelsEndpointMock.mockImplementationOnce(() => new Promise((resolve) => {
        releases.push(() => resolve({ success: true, status: 'reachable', source: 'models_endpoint', message: 'Synthetic', models: [] }));
      }));
    }
    const oldRefresh = useProviderStore.getState().refreshModelsForProviderIfNeeded('provider-openai', 'provider_selection');
    await flushAsyncWork();
    let finishSave!: () => void;
    updateProviderConfigMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSave = resolve; }));
    const update = useProviderStore.getState().updateProviderConfig('provider-openai', { baseUrl: 'https://new.invalid/v1' });
    await flushAsyncWork();
    await useProviderStore.getState().refreshModelsForProviderIfNeeded('provider-openai', 'pre_send');
    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(1);
    finishSave();
    await update;
    const currentRefresh = useProviderStore.getState().refreshModelsForProviderIfNeeded('provider-openai', 'provider_selection');
    await flushAsyncWork();
    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(2);
    expect(probeModelsEndpointMock).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: 'https://new.invalid/v1' }));
    releases[0]();
    await oldRefresh;
    const sharedRefresh = useProviderStore.getState().refreshModelsForProviderIfNeeded('provider-openai', 'manual');
    await flushAsyncWork();
    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(2);
    releases[1]();
    await Promise.all([currentRefresh, sharedRefresh]);
  });

  it('uses a stored API key to scan models after a restart', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();

    await providerStore.useProviderStore
      .getState()
      .scanModelsForProvider('provider-openai');

    expect(revealProviderApiKeyMock).toHaveBeenCalledTimes(1);
    expect(probeModelsEndpointMock).toHaveBeenCalledWith({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-api-key',
      providerId: 'openai',
      providerType: 'openai',
    });
    expect(providerStore.useProviderStore.getState().providerConfigs[0]).toMatchObject({
      hasStoredApiKey: true,
      apiKey: 'test-api-key',
      apiKeyLoaded: true,
    });
  });

  it('initializes without auto-revealing stored API keys', async () => {
    const providerStore = await loadProviderStore();

    await providerStore.useProviderStore.getState().initialize();

    expect(loadPreferenceMock).not.toHaveBeenCalled();
    expect(aiProvisionMacroAiMock).toHaveBeenCalledTimes(1);
    expect(revealProviderApiKeyMock).not.toHaveBeenCalled();
    expect(probeProviderReachabilityMock).not.toHaveBeenCalled();
    expect(providerStore.useProviderStore.getState().selectedProviderId).toBeNull();
    expect(providerStore.useProviderStore.getState().selectedModelId).toBeNull();
  });

  it.each([true, false])('selects the managed Fast model only when asked to select a default (%s)', async (selectDefault) => {
    listProviderConfigsMock.mockImplementationOnce(async () => [
      {
        id: 'macro-ai',
        name: 'Andrologic',
        provider_type: 'openai',
        base_url: 'https://lmstudio.andrologic.ai/v1',
        api_key: null,
        has_stored_api_key: true,
        is_enabled: true,
        is_local: false,
        auth_status: null,
        auth_source: null,
        plan_type: null,
        account_label: null,
        token_expires_at: null,
        created_at: '2026-08-10T00:00:00.000Z',
        updated_at: '2026-08-10T00:00:00.000Z',
      },
    ]);
    listProviderModelsMock.mockImplementationOnce(
      async () =>
        [
          dbModel('macro-ai', 'macro-ai', {
            name: 'Macro AI Fast',
            context_window_tokens: 200_000,
            input_limit_tokens: 200_000,
            output_limit_tokens: 16_384,
            context_window_source: 'provider_metadata',
          }),
          dbModel('macro-ai', 'macro-ai-deep', {
            name: 'Macro AI Deep',
            context_window_tokens: 200_000,
            input_limit_tokens: 200_000,
            output_limit_tokens: 16_384,
            context_window_source: 'provider_metadata',
          }),
        ] as never[]
    );
    const providerStore = await loadProviderStore();

    await providerStore.useProviderStore.getState().initialize(undefined, { selectDefault });

    expect(providerStore.useProviderStore.getState().initialProviderConfigStatus).toBe('ready');
    expect(providerStore.useProviderStore.getState().selectedProviderId).toBe(selectDefault ? 'macro-ai' : null);
    expect(providerStore.useProviderStore.getState().selectedModelId).toBe(selectDefault ? 'macro-ai' : null);
  });

  it('clears cached secret metadata when the key is removed', async () => {
    const manualModel = dbModel('provider-openai', 'manual-model', { is_manual: true });
    upsertProviderModelsMock.mockImplementationOnce(async () => [manualModel] as never[]);
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    await providerStore.useProviderStore.getState().resolveProviderApiKey('provider-openai');
    providerStore.useProviderStore.setState({
      selectedProviderId: 'provider-openai',
      selectedModelId: 'gpt-old',
    });

    await providerStore.useProviderStore.getState().updateProviderConfig('provider-openai', {
      apiKey: '',
    });

    expect(updateProviderConfigMock).toHaveBeenCalledTimes(1);
    expect(updateProviderConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({ isEnabled: false })
    );
    expect(providerStore.useProviderStore.getState().providerConfigs[0]).toMatchObject({
      hasStoredApiKey: false,
      apiKey: undefined,
      apiKeyLoaded: true,
    });
    expect(providerStore.useProviderStore.getState().selectedProviderId).toBeNull();
    expect(providerStore.useProviderStore.getState().selectedModelId).toBeNull();
    expect(upsertProviderModelsMock).toHaveBeenCalledWith({
      providerId: 'provider-openai',
      models: [],
      replaceDiscovered: true,
    });
    expect(providerStore.useProviderStore.getState().modelsByProvider['provider-openai'])
      .toEqual([expect.objectContaining({ id: 'manual-model' })]);

    listProviderModelsMock.mockImplementationOnce(async () => [manualModel] as never[]);
    await providerStore.useProviderStore.getState().loadProviderModels('provider-openai');
    expect(providerStore.useProviderStore.getState().modelsByProvider['provider-openai'])
      .toEqual([expect.objectContaining({ id: 'manual-model' })]);
  });

  it('rescans models and replaces a stale selection after updating a provider key', async () => {
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => ({
      success: true,
      status: 'reachable' as const,
      source: 'models_endpoint' as const,
      message: 'Connected! Found 1 model.',
      models: [{ id: 'gpt-new', name: 'GPT New' }],
    }));
    upsertProviderModelsMock.mockImplementationOnce(async () => [
      dbModel('provider-openai', 'gpt-new'),
    ] as never[]);
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    providerStore.useProviderStore.setState({
      selectedProviderId: 'provider-openai',
      selectedModelId: 'gpt-old',
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-old',
            name: 'GPT Old',
            provider_id: 'provider-openai',
            isEnabled: true,
          },
        ],
      },
    });

    await providerStore.useProviderStore.getState().updateProviderConfig('provider-openai', {
      apiKey: 'replacement-api-key',
    });

    expect(updateProviderConfigMock).toHaveBeenCalledTimes(1);
    expect(updateProviderConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({ isEnabled: true })
    );
    expect(revealProviderApiKeyMock).not.toHaveBeenCalled();
    expect(probeModelsEndpointMock).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'replacement-api-key' })
    );
    expect(providerStore.useProviderStore.getState().modelsByProvider['provider-openai'])
      .toEqual([expect.objectContaining({ id: 'gpt-new' })]);
    expect(providerStore.useProviderStore.getState().selectedModelId).toBe('gpt-new');
  });

  it('ignores an obsolete model scan after the provider key changes', async () => {
    let resolveOldScan!: (result: unknown) => void;
    const oldScan = new Promise<unknown>((resolve) => {
      resolveOldScan = resolve;
    });
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => oldScan);
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => ({
      success: true,
      status: 'reachable' as const,
      source: 'models_endpoint' as const,
      message: 'Connected! Found 1 model.',
      models: [{ id: 'gpt-new', name: 'GPT New' }],
    }));
    upsertProviderModelsMock.mockImplementationOnce(async () => [
      dbModel('provider-openai', 'gpt-new'),
    ] as never[]);

    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    const obsoleteScan = providerStore.useProviderStore
      .getState()
      .scanModelsForProvider('provider-openai');
    await flushAsyncWork();

    await providerStore.useProviderStore.getState().updateProviderConfig('provider-openai', {
      apiKey: 'replacement-api-key',
    });
    resolveOldScan({
      success: true,
      status: 'reachable',
      source: 'models_endpoint',
      message: 'Connected! Found 1 model.',
      models: [{ id: 'gpt-old', name: 'GPT Old' }],
    });
    await obsoleteScan;

    expect(upsertProviderModelsMock).toHaveBeenCalledTimes(1);
    expect(upsertProviderModelsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'provider-openai',
        replaceDiscovered: true,
        models: [expect.objectContaining({ model_id: 'gpt-new' })],
      })
    );
    expect(providerStore.useProviderStore.getState().modelsByProvider['provider-openai'])
      .toEqual([expect.objectContaining({ id: 'gpt-new' })]);
  });

  it('rescans a local provider when its optional token is removed', async () => {
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => ({
      success: true,
      status: 'reachable' as const,
      source: 'models_endpoint' as const,
      message: 'Connected! Found 1 model.',
      models: [{ id: 'qwen-local', name: 'Qwen Local' }],
    }));
    upsertProviderModelsMock.mockImplementationOnce(async () => [
      dbModel('ollama', 'qwen-local'),
    ] as never[]);
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'ollama',
          name: 'Ollama',
          providerType: 'ollama',
          baseUrl: 'http://localhost:11434/v1',
          apiKey: 'optional-token',
          hasStoredApiKey: true,
          apiKeyLoaded: true,
          isEnabled: true,
          isLocal: true,
        },
      ],
      selectedProviderId: 'ollama',
      selectedModelId: 'stale-local-model',
      modelsByProvider: {
        ollama: [
          {
            id: 'stale-local-model',
            name: 'Stale Local Model',
            provider_id: 'ollama',
            isEnabled: true,
          },
        ],
      },
    });

    await providerStore.useProviderStore.getState().updateProviderConfig('ollama', {
      apiKey: '',
    });

    expect(probeModelsEndpointMock).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: undefined, providerType: 'ollama' })
    );
    expect(upsertProviderModelsMock).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'ollama', replaceDiscovered: true })
    );
    expect(providerStore.useProviderStore.getState().selectedProviderId).toBe('ollama');
    expect(providerStore.useProviderStore.getState().selectedModelId).toBe('qwen-local');
  });

  it('purges queued model persistence when a provider is deleted during a scan', async () => {
    let resolveScan!: (result: unknown) => void;
    const deferredScan = new Promise<unknown>((resolve) => {
      resolveScan = resolve;
    });
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => deferredScan);
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    const scan = providerStore.useProviderStore
      .getState()
      .scanModelsForProvider('provider-openai');
    await flushAsyncWork();

    await providerStore.useProviderStore.getState().deleteProviderConfig('provider-openai');
    resolveScan({
      success: true,
      status: 'reachable',
      source: 'models_endpoint',
      message: 'Connected! Found 1 model.',
      models: [{ id: 'gpt-obsolete', name: 'GPT Obsolete' }],
    });
    await scan;

    expect(upsertProviderModelsMock).toHaveBeenCalledTimes(1);
    expect(upsertProviderModelsMock).toHaveBeenCalledWith({
      providerId: 'provider-openai',
      models: [],
      replaceDiscovered: true,
    });
    expect(providerStore.useProviderStore.getState().providerConfigs).toEqual([]);
    expect(providerStore.useProviderStore.getState().modelsByProvider['provider-openai'])
      .toBeUndefined();
  });

  it('keeps a deleted provider removed when model cleanup fails', async () => {
    upsertProviderModelsMock.mockImplementationOnce(async () => {
      throw new Error('cleanup unavailable');
    });
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();

    await providerStore.useProviderStore.getState().deleteProviderConfig('provider-openai');

    expect(providerStore.useProviderStore.getState().providerConfigs).toEqual([]);
    expect(providerStore.useProviderStore.getState().modelsByProvider['provider-openai'])
      .toBeUndefined();
    expect(providerStore.useProviderStore.getState().lastError)
      .toContain('Provider deleted, but model cleanup failed: cleanup unavailable');
  });

  it('runs the deletion purge after an in-flight model metadata write', async () => {
    let resolveMetadataWrite!: (models: unknown[]) => void;
    const metadataWrite = new Promise<unknown[]>((resolve) => {
      resolveMetadataWrite = resolve;
    });
    upsertProviderModelsMock.mockImplementationOnce(async () => metadataWrite as never);
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    providerStore.useProviderStore.setState({
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-current',
            name: 'GPT Current',
            provider_id: 'provider-openai',
            isEnabled: true,
            contextWindowTokens: 128_000,
          },
        ],
      },
    });

    const metadataUpdate = providerStore.useProviderStore
      .getState()
      .recordProviderModelContextOverflowLimit('provider-openai', 'gpt-current', 64_000);
    await flushAsyncWork();
    const deletion = providerStore.useProviderStore
      .getState()
      .deleteProviderConfig('provider-openai');
    await flushAsyncWork();
    resolveMetadataWrite([]);
    await Promise.all([metadataUpdate, deletion]);

    expect(upsertProviderModelsMock).toHaveBeenCalledTimes(2);
    expect(upsertProviderModelsMock).toHaveBeenLastCalledWith({
      providerId: 'provider-openai',
      models: [],
      replaceDiscovered: true,
    });
    expect(providerStore.useProviderStore.getState().modelsByProvider['provider-openai'])
      .toBeUndefined();
  });

  it('persists provider settings partially', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();

    await providerStore.useProviderStore.getState().updateProviderSettings('provider-openai', {
      copilotSendTimeoutMs: 2_400_000,
    });

    expect(updateProviderSettingsMock).toHaveBeenCalledWith({
      providerId: 'provider-openai',
      copilotSendTimeoutMs: 2_400_000,
    });
    expect(providerStore.useProviderStore.getState().providerSettingsById['provider-openai'])
      .toMatchObject({
        filterFreeModels: false,
        copilotSendTimeoutMs: 2_400_000,
      });
  });

  it('keeps rapid provider setting saves in request order through the backend', async () => {
    let releaseFirstWrite: (() => void) | undefined;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    updateProviderSettingsMock.mockImplementationOnce(async () => firstWrite);
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    await flushAsyncWork();

    const first = providerStore.useProviderStore.getState().updateProviderSettings(
      'provider-openai',
      { copilotSendTimeoutMs: 120_000 },
    );
    const second = providerStore.useProviderStore.getState().updateProviderSettings(
      'provider-openai',
      { copilotSendTimeoutMs: 240_000 },
    );
    await flushAsyncWork();

    expect(updateProviderSettingsMock).toHaveBeenCalledTimes(1);
    releaseFirstWrite?.();
    await Promise.all([first, second]);

    expect(updateProviderSettingsMock.mock.calls).toEqual([
      [{ providerId: 'provider-openai', copilotSendTimeoutMs: 120_000 }],
      [{ providerId: 'provider-openai', copilotSendTimeoutMs: 240_000 }],
    ]);
    expect(providerStore.useProviderStore.getState().providerSettingsById['provider-openai'])
      .toMatchObject({ copilotSendTimeoutMs: 240_000 });
  });

  it('does not let an older provider configuration save finish after a newer one', async () => {
    let releaseFirstWrite: (() => void) | undefined;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    updateProviderConfigMock.mockImplementationOnce(async () => firstWrite);
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    await flushAsyncWork();

    const first = providerStore.useProviderStore.getState().updateProviderConfig(
      'provider-openai',
      { name: 'First name' },
    );
    const second = providerStore.useProviderStore.getState().updateProviderConfig(
      'provider-openai',
      { name: 'Second name' },
    );
    await flushAsyncWork();

    expect(updateProviderConfigMock).toHaveBeenCalledTimes(1);
    releaseFirstWrite?.();
    await Promise.all([first, second]);

    expect(updateProviderConfigMock.mock.calls.map((call) => call[0].name)).toEqual([
      'First name',
      'Second name',
    ]);
    expect(providerStore.useProviderStore.getState().providerConfigs[0]?.name)
      .toBe('Second name');
  });

  it('keeps each Copilot configuration and timeout save in one provider queue entry', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    await flushAsyncWork();
    providerStore.useProviderStore.setState((
      state: ReturnType<typeof providerStore.useProviderStore.getState>,
    ) => ({
      providerSettingsById: {
        ...state.providerSettingsById,
        'provider-openai': {
          providerId: 'provider-openai',
          filterFreeModels: false,
          copilotSendTimeoutMs: 1_800_000,
        },
      },
    }));
    updateProviderSettingsMock.mockClear();
    updateProviderConfigMock.mockClear();
    const calls: string[] = [];
    let releaseFirstTimeout: (() => void) | undefined;
    const firstTimeout = new Promise<void>((resolve) => {
      releaseFirstTimeout = resolve;
    });
    let timeoutWrite = 0;
    updateProviderSettingsMock.mockImplementation(async (params) => {
      calls.push(`timeout:${params.copilotSendTimeoutMs}`);
      timeoutWrite += 1;
      if (timeoutWrite === 1) await firstTimeout;
    });
    updateProviderConfigMock.mockImplementation(async (params) => {
      calls.push(`config:${params.name}`);
    });

    const first = providerStore.useProviderStore.getState().updateCopilotProvider(
      'provider-openai',
      { name: 'First Copilot', providerType: 'copilot', isLocal: false },
      120_000,
    );
    const second = providerStore.useProviderStore.getState().updateCopilotProvider(
      'provider-openai',
      { name: 'Second Copilot', providerType: 'copilot', isLocal: false },
      240_000,
    );
    await flushAsyncWork();

    expect(calls).toEqual(['timeout:120000']);
    releaseFirstTimeout?.();
    await Promise.all([first, second]);

    expect(calls).toEqual([
      'timeout:120000',
      'config:First Copilot',
      'timeout:240000',
      'config:Second Copilot',
    ]);
    expect(providerStore.useProviderStore.getState().providerConfigs[0]?.name)
      .toBe('Second Copilot');
    expect(providerStore.useProviderStore.getState().providerSettingsById['provider-openai'])
      .toMatchObject({ copilotSendTimeoutMs: 240_000 });
  });

  it('restores the persisted Copilot timeout when the configuration write fails', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    await flushAsyncWork();
    providerStore.useProviderStore.setState((
      state: ReturnType<typeof providerStore.useProviderStore.getState>,
    ) => ({
      providerSettingsById: {
        ...state.providerSettingsById,
        'provider-openai': {
          providerId: 'provider-openai',
          filterFreeModels: false,
          copilotSendTimeoutMs: null,
        },
      },
    }));
    updateProviderSettingsMock.mockClear();
    updateProviderConfigMock.mockClear();
    updateProviderConfigMock.mockImplementationOnce(async () => {
      throw new Error('config failed');
    });

    await expect(providerStore.useProviderStore.getState().updateCopilotProvider(
      'provider-openai',
      { name: 'Unsaved Copilot', providerType: 'copilot', isLocal: false },
      120_000,
    )).rejects.toThrow('config failed');

    expect(updateProviderSettingsMock.mock.calls.map((call) => call[0])).toEqual([
      { providerId: 'provider-openai', copilotSendTimeoutMs: 120_000 },
      { providerId: 'provider-openai', copilotSendTimeoutMs: 1_800_000 },
    ]);
    expect(providerStore.useProviderStore.getState().providerConfigs[0]?.name).toBe('OpenAI');
    expect(providerStore.useProviderStore.getState().providerSettingsById['provider-openai'])
      .toMatchObject({ copilotSendTimeoutMs: 1_800_000 });
  });

  it('queues a settings reload behind a failed Copilot save and its compensation', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    await flushAsyncWork();

    let backendTimeoutMs = 1_800_000;
    let settingsReadCount = 0;
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    getProviderSettingsMock.mockClear();
    getProviderSettingsMock.mockImplementation(async () => {
      settingsReadCount += 1;
      if (settingsReadCount === 2) {
        await reloadGate;
      }
      return {
        provider_id: 'provider-openai',
        filter_free_models: false,
        copilot_send_timeout_ms: backendTimeoutMs,
      };
    });
    updateProviderSettingsMock.mockClear();
    updateProviderSettingsMock.mockImplementation(async (params) => {
      backendTimeoutMs = params.copilotSendTimeoutMs ?? 0;
    });
    updateProviderConfigMock.mockClear();
    let rejectConfig!: (error: Error) => void;
    const blockedConfigWrite = new Promise<void>((_resolve, reject) => {
      rejectConfig = reject;
    });
    let markConfigStarted!: () => void;
    const configStarted = new Promise<void>((resolve) => {
      markConfigStarted = resolve;
    });
    updateProviderConfigMock.mockImplementationOnce(async () => {
      markConfigStarted();
      return blockedConfigWrite;
    });

    const save = providerStore.useProviderStore.getState().updateCopilotProvider(
      'provider-openai',
      { name: 'Unsaved Copilot', providerType: 'copilot', isLocal: false },
      120_000,
    );
    const saveResult = save.then(
      () => null,
      (error: unknown) => error,
    );
    await configStarted;

    const timeoutDuringConfigWrite = backendTimeoutMs;
    const reload = providerStore.useProviderStore.getState().loadProviderSettings(
      'provider-openai',
    );
    await flushAsyncWork();
    const readsBeforeRollback = getProviderSettingsMock.mock.calls.length;

    rejectConfig(new Error('config failed'));
    const saveError = await saveResult;
    await flushAsyncWork();

    const timeoutAfterRollback = backendTimeoutMs;
    const readsAfterRollback = getProviderSettingsMock.mock.calls.length;
    releaseReload();
    await reload;

    expect(saveError).toBeInstanceOf(Error);
    expect((saveError as Error).message).toBe('config failed');
    expect(timeoutDuringConfigWrite).toBe(120_000);
    expect(readsBeforeRollback).toBe(1);
    expect(timeoutAfterRollback).toBe(1_800_000);
    expect(readsAfterRollback).toBe(2);
    expect(providerStore.useProviderStore.getState().providerConfigs[0]?.name).toBe('OpenAI');
    expect(providerStore.useProviderStore.getState().providerSettingsById['provider-openai'])
      .toMatchObject({ copilotSendTimeoutMs: 1_800_000 });
  });

  it('reports both the Copilot save failure and a failed timeout compensation', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();
    await flushAsyncWork();
    providerStore.useProviderStore.setState((
      state: ReturnType<typeof providerStore.useProviderStore.getState>,
    ) => ({
      providerSettingsById: {
        ...state.providerSettingsById,
        'provider-openai': {
          providerId: 'provider-openai',
          filterFreeModels: false,
          copilotSendTimeoutMs: 1_800_000,
        },
      },
    }));
    updateProviderSettingsMock.mockClear();
    updateProviderConfigMock.mockClear();
    updateProviderSettingsMock
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => {
        throw new Error('rollback failed');
      });
    updateProviderConfigMock.mockImplementationOnce(async () => {
      throw new Error('config failed');
    });

    await expect(providerStore.useProviderStore.getState().updateCopilotProvider(
      'provider-openai',
      { name: 'Unsaved Copilot', providerType: 'copilot', isLocal: false },
      120_000,
    )).rejects.toThrow(
      'config failed. Failed to restore the Copilot timeout: rollback failed',
    );
  });

  it('persists providerType and isLocal when updating an existing provider', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();

    await providerStore.useProviderStore.getState().updateProviderConfig('provider-openai', {
      providerType: 'anthropic',
      isLocal: true,
    });

    expect(updateProviderConfigMock).toHaveBeenCalledWith({
      id: 'provider-openai',
      name: undefined,
      providerType: 'anthropic',
      baseUrl: undefined,
      apiKey: undefined,
      isLocal: true,
      isEnabled: true,
    });
    expect(providerStore.useProviderStore.getState().providerConfigs[0]).toMatchObject({
      providerType: 'anthropic',
      isLocal: true,
    });
  });

  it('scans models immediately after creating a provider with an API key', async () => {
    const providerStore = await loadProviderStore();

    await providerStore.useProviderStore.getState().createProviderConfig({
      name: 'Created Provider',
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-api-key',
      isLocal: false,
    });

    expect(createProviderConfigMock).toHaveBeenCalledTimes(1);
    expect(createProviderConfigMock).toHaveBeenCalledWith({
      name: 'Created Provider',
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-api-key',
      isLocal: false,
    });
    expect(revealProviderApiKeyMock).not.toHaveBeenCalled();
    expect(probeModelsEndpointMock).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'test-api-key' })
    );
    expect(fetchModelsFromProviderMock).not.toHaveBeenCalled();
    expect(probeProviderReachabilityMock).not.toHaveBeenCalled();
  });

  it('infers local custom Ollama providers without a separate enabled flag', async () => {
    const providerStore = await loadProviderStore();

    await providerStore.useProviderStore.getState().createProviderConfig({
      name: 'Custom Ollama',
      providerType: 'ollama',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: '',
      isLocal: false,
    });

    expect(createProviderConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({ isLocal: true })
    );
  });

  it('rejects a second ChatGPT OAuth start while one is active', async () => {
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      authRequestIdsByProvider: { chatgpt: 'already-started' },
    });

    await expect(
      providerStore.useProviderStore.getState().startChatGptAuth('chatgpt')
    ).rejects.toThrow('ChatGPT login is already in progress');
  });

  it('rejects provider mutations outside desktop IPC', async () => {
    tauriAvailable = false;
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: false,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: false,
        },
      ],
      providers: [],
      lastError: null,
    });

    await expect(
      providerStore.useProviderStore.getState().createProviderConfig({
        name: 'Created Provider',
        providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'test-api-key',
        isLocal: false,
      })
    ).rejects.toThrow('Provider configuration requires the Macro desktop Tauri runtime. Remote mode is not available in Macro 0.1.');
    await expect(
      providerStore.useProviderStore.getState().updateProviderConfig('provider-openai', {
        apiKey: 'test-api-key',
      })
    ).rejects.toThrow('Provider configuration requires the Macro desktop Tauri runtime. Remote mode is not available in Macro 0.1.');
    await expect(
      providerStore.useProviderStore.getState().deleteProviderConfig('provider-openai')
    ).rejects.toThrow('Provider configuration requires the Macro desktop Tauri runtime. Remote mode is not available in Macro 0.1.');

    expect(createProviderConfigMock).not.toHaveBeenCalled();
    expect(updateProviderConfigMock).not.toHaveBeenCalled();
    expect(providerStore.useProviderStore.getState().lastError).toBe(
      'Provider configuration requires the Macro desktop Tauri runtime. Remote mode is not available in Macro 0.1.'
    );
  });

  it('reassigns the selected provider and model when the selected provider is deleted', async () => {
    const providerStore = await loadProviderStore();
    const fallbackProvider = {
      id: 'provider-fallback',
      name: 'Fallback',
      providerType: 'openai',
      baseUrl: 'https://fallback.example.test/v1',
      apiKey: 'fallback-key',
      hasStoredApiKey: true,
      apiKeyLoaded: true,
      isEnabled: true,
      isLocal: false,
      nativeToolCalling: true,
    };

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'openai-key',
          hasStoredApiKey: true,
          apiKeyLoaded: true,
          isEnabled: true,
          isLocal: false,
          nativeToolCalling: true,
        },
        fallbackProvider,
      ],
      providers: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          status: 'online',
          baseUrl: 'https://api.openai.com/v1',
          isEnabled: true,
          nativeToolCalling: true,
        },
        {
          id: 'provider-fallback',
          name: 'Fallback',
          status: 'online',
          baseUrl: fallbackProvider.baseUrl,
          isEnabled: true,
          nativeToolCalling: true,
        },
      ],
      modelsByProvider: {
        'provider-openai': [dbModel('provider-openai', 'old-model')],
        'provider-fallback': [dbModel('provider-fallback', 'fallback-model')],
      },
      selectedProviderId: 'provider-openai',
      selectedModelId: 'old-model',
      selectedReasoningEffort: 'medium',
      providerSettingsById: {
        'provider-openai': {
          providerId: 'provider-openai',
          filterFreeModels: false,
          copilotSendTimeoutMs: null,
        },
      },
    });

    await providerStore.useProviderStore.getState().deleteProviderConfig('provider-openai');

    const state = providerStore.useProviderStore.getState();
    expect(deleteProviderConfigMock).toHaveBeenCalledWith('provider-openai');
    expect(state.selectedProviderId).toBe('provider-fallback');
    expect(state.selectedModelId).toBe('db-provider-fallback-fallback-model');
    expect(state.selectedReasoningEffort).toBeNull();
    expect(state.providerConfigs.map((provider: { id: string }) => provider.id)).toEqual([
      'provider-fallback',
    ]);
    expect(state.modelsByProvider['provider-openai']).toBeUndefined();
    expect(state.providerSettingsById['provider-openai']).toBeUndefined();
  });

  it('invalidates previous reachability when the base URL changes', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();

    providerStore.useProviderStore.setState({
      providerReachabilityById: {
        'provider-openai': {
          status: 'reachable',
          lastVerifiedAt: '2026-04-04T00:00:00.000Z',
          lastVerifiedBy: 'models_endpoint',
        },
      },
      connectionStatus: {
        'provider-openai': 'online',
      },
    });

    await providerStore.useProviderStore.getState().updateProviderConfig('provider-openai', {
      baseUrl: 'https://proxy.example.com/v1',
    });

    expect(providerStore.useProviderStore.getState().providerReachabilityById['provider-openai']).toBeUndefined();
    expect(providerStore.useProviderStore.getState().connectionStatus['provider-openai']).toBeUndefined();
  });

  it('promotes a provider to reachable after a successful runtime response', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();

    providerStore.useProviderStore
      .getState()
      .markProviderReachable('provider-openai', { modelId: 'MiniMax-M2.7' });

    expect(providerStore.useProviderStore.getState().providerReachabilityById['provider-openai']).toMatchObject({
      status: 'reachable',
      lastVerifiedBy: 'chat_completion_runtime',
      modelIdUsed: 'MiniMax-M2.7',
    });
    expect(providerStore.useProviderStore.getState().connectionStatus['provider-openai']).toBe('online');
  });

  it('passes known models to the reachability probe for fallback verification', async () => {
    const providerStore = await loadProviderStore();
    await providerStore.useProviderStore.getState().loadProviderConfigs();

    providerStore.useProviderStore.setState({
      selectedProviderId: 'provider-openai',
      selectedModelId: 'MiniMax-M2.7',
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'MiniMax-M2.7',
            name: 'MiniMax-M2.7',
            provider_id: 'provider-openai',
            isEnabled: true,
          },
        ],
      },
    });

    await providerStore.useProviderStore.getState().testConnection('provider-openai');

    expect(probeProviderReachabilityMock).toHaveBeenCalledWith(
      expect.objectContaining({
        preferredModelId: 'MiniMax-M2.7',
        modelIds: [],
      })
    );
  });

  it('falls back to the new model default reasoning effort when the previous effort is invalid', async () => {
    const providerStore = await loadProviderStore();

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: false,
        },
      ],
      providers: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          status: 'online',
          baseUrl: 'https://api.openai.com/v1',
          isLocal: false,
          isEnabled: true,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-5.4-pro',
            name: 'GPT-5.4 Pro',
            provider_id: 'provider-openai',
            isEnabled: true,
            reasoningEfforts: ['medium', 'high', 'xhigh'],
            defaultReasoningEffort: 'medium',
          },
          {
            id: 'gpt-5-pro',
            name: 'GPT-5 Pro',
            provider_id: 'provider-openai',
            isEnabled: true,
            reasoningEfforts: ['high'],
            defaultReasoningEffort: 'high',
          },
        ],
      },
      selectedProviderId: 'provider-openai',
      selectedModelId: 'gpt-5.4-pro',
      selectedReasoningEffort: 'xhigh',
    });

    providerStore.useProviderStore.getState().selectModel('gpt-5-pro');

    expect(providerStore.useProviderStore.getState().selectedModelId).toBe('gpt-5-pro');
    expect(providerStore.useProviderStore.getState().selectedReasoningEffort).toBe('high');
  });

  it('commits a restored selection atomically and normalizes the reasoning effort', async () => {
    const providerStore = await loadProviderStore();

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: false,
        },
      ],
      providers: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          status: 'online',
          baseUrl: 'https://api.openai.com/v1',
          isLocal: false,
          isEnabled: true,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-5-pro',
            name: 'GPT-5 Pro',
            provider_id: 'provider-openai',
            isEnabled: true,
            reasoningEfforts: ['high'],
            defaultReasoningEffort: 'high',
          },
        ],
      },
      selectedProviderId: null,
      selectedModelId: null,
      selectedReasoningEffort: null,
    });

    const refresh = mock(async () => { throw new Error('Unavailable catalogue endpoint'); });
    providerStore.useProviderStore.setState({ refreshModelsForProviderIfNeeded: refresh });
    const lifecycle = createLifecycleScope();
    const committed = await providerStore.useProviderStore.getState().commitRestoredSelection({
      providerId: 'provider-openai',
      modelId: 'gpt-5-pro',
      reasoningEffort: 'xhigh',
    }, { lifecycle });
    expect(refresh).not.toHaveBeenCalled();

    expect(committed).toEqual({
      providerId: 'provider-openai',
      modelId: 'gpt-5-pro',
      reasoningEffort: 'high',
    });
    expect(providerStore.useProviderStore.getState().selectedProviderId).toBe('provider-openai');
    expect(providerStore.useProviderStore.getState().selectedModelId).toBe('gpt-5-pro');
    expect(providerStore.useProviderStore.getState().selectedReasoningEffort).toBe('high');
  });

  it('hides reasoning efforts for the session after a model is marked unsupported', async () => {
    const providerStore = await loadProviderStore();

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: false,
        },
      ],
      providers: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          status: 'online',
          baseUrl: 'https://api.openai.com/v1',
          isLocal: false,
          isEnabled: true,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-5',
            name: 'GPT-5',
            provider_id: 'provider-openai',
            isEnabled: true,
            reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
            defaultReasoningEffort: 'medium',
          },
        ],
      },
      selectedProviderId: 'provider-openai',
      selectedModelId: 'gpt-5',
      selectedReasoningEffort: 'medium',
      reasoningUnsupportedModelKeys: {},
    });

    expect(
      providerStore.useProviderStore
        .getState()
        .getAvailableReasoningEfforts('provider-openai', 'gpt-5')
    ).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
    ]);

    providerStore.useProviderStore
      .getState()
      .markReasoningUnsupportedForModel('provider-openai', 'gpt-5');

    expect(providerStore.useProviderStore.getState().selectedReasoningEffort).toBeNull();
    expect(
      providerStore.useProviderStore
        .getState()
        .getAvailableReasoningEfforts('provider-openai', 'gpt-5')
    ).toEqual([]);
  });

  it('removes only a rejected reasoning effort for the current session', async () => {
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      modelsByProvider: {
        'provider-openai': [{
          id: 'gpt-5.6',
          name: 'GPT-5.6',
          provider_id: 'provider-openai',
          isEnabled: true,
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultReasoningEffort: 'medium',
        }],
      },
      selectedProviderId: 'provider-openai',
      selectedModelId: 'gpt-5.6',
      selectedReasoningEffort: 'xhigh',
      reasoningUnsupportedModelKeys: {},
    });

    providerStore.useProviderStore
      .getState()
      .markReasoningEffortUnsupportedForModel('provider-openai', 'gpt-5.6', 'xhigh');

    expect(providerStore.useProviderStore.getState().selectedReasoningEffort).toBe('medium');
    expect(
      providerStore.useProviderStore
        .getState()
        .getAvailableReasoningEfforts('provider-openai', 'gpt-5.6'),
    ).toEqual(['low', 'medium', 'high', 'max']);
  });

  it('records provider overflow limits when the observed limit lowers catalog metadata', async () => {
    const providerStore = await loadProviderStore();

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: false,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-catalog',
            name: 'GPT Catalog',
            provider_id: 'provider-openai',
            isEnabled: true,
            contextWindowTokens: 128_000,
            contextWindowSource: 'models_dev',
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .recordProviderModelContextOverflowLimit(
        'provider-openai',
        'gpt-catalog',
        64_000
      );

    expect(upsertProviderModelsMock).toHaveBeenCalledWith({
      providerId: 'provider-openai',
      models: [
        expect.objectContaining({
          model_id: 'gpt-catalog',
          context_window_tokens: 64_000,
          context_window_source: 'provider_overflow_error',
        }),
      ],
    });
    expect(
      providerStore.useProviderStore.getState().modelsByProvider[
        'provider-openai'
      ][0]
    ).toMatchObject({
      contextWindowTokens: 64_000,
      contextWindowSource: 'provider_overflow_error',
    });
  });

  it('resets a learned provider overflow limit back to catalog metadata', async () => {
    const providerStore = await loadProviderStore();
    catalogTestables.writeCachedCatalog({
      fetchedAt: new Date().toISOString(),
      providers: {
        openai: {
          id: 'openai',
          models: {
            'gpt-catalog': {
              id: 'gpt-catalog',
              limit: { context: 222_000, input: 200_000, output: 16_000 },
            },
          },
        },
      },
    });

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: false,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-catalog',
            name: 'GPT Catalog',
            provider_id: 'provider-openai',
            isEnabled: true,
            contextWindowTokens: 64_000,
            inputLimitTokens: 123_000,
            outputLimitTokens: 8_000,
            contextWindowSource: 'provider_overflow_error',
            contextLimitsUpdatedAt: '2026-05-10T00:00:00.000Z',
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .resetProviderModelContextOverflowLimit('provider-openai', 'gpt-catalog');

    expect(
      providerStore.useProviderStore.getState().modelsByProvider[
        'provider-openai'
      ][0]
    ).toMatchObject({
      contextWindowTokens: 222_000,
      inputLimitTokens: 123_000,
      outputLimitTokens: 8_000,
      contextWindowSource: 'models_dev',
    });
    expect(upsertProviderModelsMock).toHaveBeenCalledWith({
      providerId: 'provider-openai',
      models: [
        expect.objectContaining({
          model_id: 'gpt-catalog',
          context_window_tokens: 222_000,
          input_limit_tokens: 123_000,
          output_limit_tokens: 8_000,
          context_window_source: 'models_dev',
        }),
      ],
    });
  });

  it('does not replace user overrides or increase known provider limits from overflow hints', async () => {
    const providerStore = await loadProviderStore();

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: false,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'manual-model',
            name: 'Manual Model',
            provider_id: 'provider-openai',
            isEnabled: true,
            contextWindowTokens: 16_000,
            contextWindowSource: 'user_override',
          },
          {
            id: 'provider-model',
            name: 'Provider Model',
            provider_id: 'provider-openai',
            isEnabled: true,
            contextWindowTokens: 64_000,
            contextWindowSource: 'provider_metadata',
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .recordProviderModelContextOverflowLimit(
        'provider-openai',
        'manual-model',
        8_000
      );
    await providerStore.useProviderStore
      .getState()
      .recordProviderModelContextOverflowLimit(
        'provider-openai',
        'provider-model',
        128_000
      );

    expect(upsertProviderModelsMock).not.toHaveBeenCalled();
    expect(
      providerStore.useProviderStore.getState().modelsByProvider[
        'provider-openai'
      ]
    ).toMatchObject([
      {
        id: 'manual-model',
        contextWindowTokens: 16_000,
        contextWindowSource: 'user_override',
      },
      {
        id: 'provider-model',
        contextWindowTokens: 64_000,
        contextWindowSource: 'provider_metadata',
      },
    ]);
  });

  it('persists a user context window override for any provider model', async () => {
    const providerStore = await loadProviderStore();

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'lmstudio',
          name: 'LM Studio',
          providerType: 'lmstudio',
          baseUrl: 'http://localhost:1234/v1',
          hasStoredApiKey: false,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: true,
        },
      ],
      modelsByProvider: {
        lmstudio: [
          {
            id: 'qwen/qwen3-coder',
            name: 'Qwen3 Coder',
            provider_id: 'lmstudio',
            isEnabled: true,
            contextWindowTokens: 16_000,
            contextWindowSource: 'provider_metadata',
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .setProviderModelContextWindowOverride('lmstudio', 'qwen/qwen3-coder', 32_768);

    expect(upsertProviderModelsMock).toHaveBeenCalledWith({
      providerId: 'lmstudio',
      models: [
        expect.objectContaining({
          model_id: 'qwen/qwen3-coder',
          context_window_tokens: 32_768,
          context_window_source: 'user_override',
        }),
      ],
    });
    expect(
      providerStore.useProviderStore.getState().modelsByProvider.lmstudio[0]
    ).toMatchObject({
      contextWindowTokens: 32_768,
      contextWindowSource: 'user_override',
    });
  });

  it('refreshes selected model context metadata when the selected model has no reliable window', async () => {
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'lmstudio',
          name: 'LM Studio',
          providerType: 'lmstudio',
          baseUrl: 'http://localhost:1234/v1',
          hasStoredApiKey: false,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: true,
        },
      ],
      modelsByProvider: {
        lmstudio: [
          {
            id: 'qwen/qwen3-coder',
            name: 'Qwen3 Coder',
            provider_id: 'lmstudio',
            isEnabled: true,
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .ensureSelectedModelContextMetadata('lmstudio', 'qwen/qwen3-coder', 'pre_send');

    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes loaded models from the context catalog and persists reliable enrichments', async () => {
    const providerStore = await loadProviderStore();
    catalogTestables.writeCachedCatalog({
      fetchedAt: new Date().toISOString(),
      providers: {
        openai: {
          id: 'openai',
          models: {
            'gpt-catalog': {
              id: 'gpt-catalog',
              limit: { context: 222_000, input: 200_000, output: 16_000 },
            },
          },
        },
      },
    });

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: false,
          isEnabled: true,
          isLocal: false,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-catalog',
            name: 'GPT Catalog',
            provider_id: 'provider-openai',
            isEnabled: true,
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .refreshLoadedModelContextCatalog('provider-openai');

    expect(
      providerStore.useProviderStore.getState().modelsByProvider[
        'provider-openai'
      ][0]
    ).toMatchObject({
      contextWindowTokens: 222_000,
      inputLimitTokens: 200_000,
      outputLimitTokens: 16_000,
      contextWindowSource: 'models_dev',
    });
    expect(upsertProviderModelsMock).toHaveBeenCalledWith({
      providerId: 'provider-openai',
      models: [
        expect.objectContaining({
          model_id: 'gpt-catalog',
          context_window_tokens: 222_000,
          context_window_source: 'models_dev',
        }),
      ],
    });
  });

  for (const desktop of [false, true]) {
    for (const source of ['provider_metadata', 'model_metadata'] as const) {
      it(`preserves a known ${source} window and its date after an incomplete scan, desktop=${desktop}`, async () => {
        tauriAvailable = desktop;
        const { useProviderStore: store } = await loadProviderStore();
        catalogTestables.writeCachedCatalog({ fetchedAt: new Date().toISOString(), providers: {
          openai: { models: { 'gpt-5': { limit: { context: 400_000 } } } },
        } });
        (probeModelsEndpointMock as unknown as {
          mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
        }).mockImplementationOnce(async () => ({ success: true, status: 'reachable', source: 'models_endpoint',
          message: 'Connected', models: [{ id: 'gpt-5', name: 'GPT-5' }] }));
        store.setState({ providerConfigs: [{ id: 'provider-openai', name: 'OpenAI', providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1', apiKey: 'synthetic', hasStoredApiKey: true,
          apiKeyLoaded: true, isEnabled: true, isLocal: false }],
          modelsByProvider: { 'provider-openai': [{ id: 'gpt-5', name: 'GPT-5', provider_id: 'provider-openai',
            isEnabled: true, contextWindowTokens: 123_000, contextWindowSource: source,
            contextLimitsUpdatedAt: '2026-10-01', inputLimitTokens: 100_000, outputLimitTokens: 8_000 }] } });
        await store.getState().scanModelsForProvider('provider-openai');
        if (desktop) {
          expect(upsertProviderModelsMock.mock.calls.at(-1)?.[0].models[0]).toMatchObject({
            context_window_tokens: 123_000, context_window_source: source, context_limits_updated_at: '2026-10-01',
            input_limit_tokens: 100_000, output_limit_tokens: 8_000,
          });
        } else {
          expect(store.getState().modelsByProvider['provider-openai'][0]).toMatchObject({
            contextWindowTokens: 123_000, contextWindowSource: source, contextLimitsUpdatedAt: '2026-10-01',
            inputLimitTokens: 100_000, outputLimitTokens: 8_000,
          });
        }
      });
    }
  }

  it('preserves user context overrides when provider scans return metadata', async () => {
    const providerStore = await loadProviderStore();
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => ({
      success: true,
      status: 'reachable',
      source: 'models_endpoint',
      message: 'Connected! Found 1 model.',
      models: [
        {
          id: 'manual-model',
          name: 'Manual Model',
          context_length: 200_000,
          max_input_tokens: 180_000,
        },
      ],
    }));

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: true,
          apiKey: 'test-api-key',
          isEnabled: true,
          isLocal: false,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'manual-model',
            name: 'Manual Model',
            provider_id: 'provider-openai',
            isEnabled: true,
            contextWindowTokens: 16_000,
            contextWindowSource: 'user_override',
            contextLimitsUpdatedAt: '2026-05-10T00:00:00.000Z',
            outputLimitTokens: 12_000,
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .scanModelsForProvider('provider-openai');

    expect(upsertProviderModelsMock).toHaveBeenCalledWith({
      providerId: 'provider-openai',
      replaceDiscovered: true,
      models: [
        expect.objectContaining({
          model_id: 'manual-model',
          context_window_tokens: 16_000,
          input_limit_tokens: 180_000,
          output_limit_tokens: 12_000,
          context_window_source: 'user_override',
        }),
      ],
    });
  });

  it('persists and exposes provider-supplied reasoning metadata from model scans', async () => {
    const providerStore = await loadProviderStore();
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => ({
      success: true,
      status: 'reachable',
      source: 'models_endpoint',
      message: 'Connected! Found 1 model.',
      models: [
        {
          id: 'provider-reasoning-model',
          name: 'Provider Reasoning Model',
          supported_reasoning_efforts: ['low', 'medium', 'high'],
          default_reasoning_effort: 'medium',
        },
      ],
    }));
    upsertProviderModelsMock.mockImplementationOnce(async () => [
      {
        id: 'db-model-1',
        provider_id: 'provider-openai',
        model_id: 'provider-reasoning-model',
        name: 'Provider Reasoning Model',
        description: null,
        owned_by: null,
        pricing_prompt: null,
        pricing_completion: null,
        pricing_request: null,
        reasoning_efforts: ['low', 'medium', 'high'],
        default_reasoning_effort: 'medium',
        context_window_tokens: null,
        input_limit_tokens: null,
        output_limit_tokens: null,
        context_window_source: null,
        context_limits_updated_at: null,
        is_enabled: true,
        is_manual: false,
        first_seen_at: '2026-05-18T00:00:00.000Z',
        last_seen_at: '2026-05-18T00:00:00.000Z',
      },
    ] as never[]);

    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: true,
          apiKey: 'test-api-key',
          isEnabled: true,
          isLocal: false,
        },
      ],
      modelsByProvider: {},
    });

    await providerStore.useProviderStore
      .getState()
      .scanModelsForProvider('provider-openai');

    expect(upsertProviderModelsMock).toHaveBeenCalledWith({
      providerId: 'provider-openai',
      replaceDiscovered: true,
      models: [
        expect.objectContaining({
          model_id: 'provider-reasoning-model',
          reasoning_efforts: ['low', 'medium', 'high'],
          default_reasoning_effort: 'medium',
        }),
      ],
    });
    expect(
      providerStore.useProviderStore
        .getState()
        .getAvailableReasoningEfforts('provider-openai', 'provider-reasoning-model')
    ).toEqual(['low', 'medium', 'high']);
  });

  it('waits for the active provider connectivity check before completing restoration', async () => {
    listProviderConfigsMock.mockImplementationOnce(async () => [
      {
        id: 'provider-openai',
        name: 'OpenAI',
        provider_type: 'openai',
        base_url: 'https://api.openai.com/v1',
        api_key: null,
        has_stored_api_key: true,
        is_enabled: true,
        is_local: false,
        auth_status: null,
        auth_source: null,
        plan_type: null,
        account_label: null,
        token_expires_at: null,
        created_at: '2026-04-04T00:00:00.000Z',
        updated_at: '2026-04-04T00:00:00.000Z',
      },
      {
        id: 'provider-anthropic',
        name: 'Anthropic',
        provider_type: 'anthropic',
        base_url: 'https://api.anthropic.com/v1',
        api_key: null,
        has_stored_api_key: true,
        is_enabled: true,
        is_local: false,
        auth_status: null,
        auth_source: null,
        plan_type: null,
        account_label: null,
        token_expires_at: null,
        created_at: '2026-04-04T00:00:00.000Z',
        updated_at: '2026-04-04T00:00:00.000Z',
      },
    ]);
    (listProviderModelsMock as unknown as {
      mockImplementation: (
        implementation: (providerId: string) => Promise<unknown>
      ) => void;
    }).mockImplementation(async (providerId: string) => [
      dbModel(providerId, `${providerId}-persisted`),
    ]);
    let resolveConnectivityCheck!: (result: unknown) => void;
    const connectivityCheck = new Promise<unknown>((resolve) => {
      resolveConnectivityCheck = resolve;
    });
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => connectivityCheck);
    const successfulConnectivityResult = {
      success: true,
      status: 'reachable',
      source: 'models_endpoint',
      message: 'Connected! Found 1 model.',
      models: [{ id: 'gpt-fresh', name: 'GPT Fresh' }],
    };
    upsertProviderModelsMock.mockImplementationOnce(async () => [
      dbModel('provider-openai', 'gpt-fresh'),
    ] as never[]);

    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      selectedProviderId: 'provider-openai',
      selectedModelId: 'provider-openai-persisted',
    });

    let initializationSettled = false;
    const initialization = providerStore.useProviderStore.getState().initialize().finally(() => {
      initializationSettled = true;
    });
    await flushAsyncWork();

    expect(initializationSettled).toBe(false);
    expect(
      providerStore.useProviderStore.getState().providerReachabilityById['provider-openai']?.status
    ).toBe('checking');
    resolveConnectivityCheck(successfulConnectivityResult);
    await initialization;

    expect(initializationSettled).toBe(true);
    expect(listProviderModelsMock).toHaveBeenCalledWith('provider-openai');
    expect(listProviderModelsMock).toHaveBeenCalledWith('provider-anthropic');
    expect(revealProviderApiKeyMock).toHaveBeenCalledTimes(1);
    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(1);
    expect(probeModelsEndpointMock).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://api.openai.com/v1',
        providerId: 'openai',
      })
    );
    expect(
      providerStore.useProviderStore.getState().modelsByProvider['provider-openai'][0]
    ).toMatchObject({ id: 'gpt-fresh' });
    expect(
      providerStore.useProviderStore.getState().modelsByProvider['provider-anthropic'][0]
    ).toMatchObject({ id: 'provider-anthropic-persisted' });
  });

  it('refreshes selected provider models once and skips repeated selections during cooldown', async () => {
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: true,
          apiKey: 'test-api-key',
          isEnabled: true,
          isLocal: false,
        },
      ],
      providers: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          status: 'online',
          baseUrl: 'https://api.openai.com/v1',
          isLocal: false,
          isEnabled: true,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-cached',
            name: 'GPT Cached',
            provider_id: 'provider-openai',
            isEnabled: true,
          },
        ],
      },
    });

    providerStore.useProviderStore.getState().selectProvider('provider-openai');
    await flushAsyncWork();
    providerStore.useProviderStore.getState().selectProvider('provider-openai');
    await flushAsyncWork();

    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(1);
  });

  it('selects a provider/model pair atomically and resolves that model’s reasoning', async () => {
    const { useProviderStore } = await loadProviderStore();
    const refresh = mock(async () => []);
    const context = mock(async () => []);
    useProviderStore.setState({
      selectedProviderId: 'previous', selectedModelId: 'shared-model', selectedReasoningEffort: 'high',
      providerConfigs: [{ id: 'target', name: 'Target', providerType: 'openai', baseUrl: 'http://localhost/v1',
        isEnabled: true, isLocal: true, hasStoredApiKey: false }],
      modelsByProvider: { target: [{ id: 'shared-model', name: 'Shared model', provider_id: 'target',
        reasoningCapability: { reasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'medium',
          transportMode: 'openai_effort', configurable: true, source: 'manual_override' } }] },
      refreshModelsForProviderIfNeeded: refresh,
      ensureSelectedModelContextMetadata: context,
    });
    const selections: Array<[string | null, string | null]> = [];
    const unsubscribe = useProviderStore.subscribe((state: { selectedProviderId: string | null; selectedModelId: string | null }) => {
      selections.push([state.selectedProviderId, state.selectedModelId]);
    });
    useProviderStore.getState().selectProviderModel('target', 'shared-model');
    unsubscribe();
    expect(selections).toEqual([['target', 'shared-model']]);
    expect(useProviderStore.getState().selectedReasoningEffort).toBe('medium');
    expect(refresh).toHaveBeenCalledWith('target', 'provider_selection');
    expect(context).toHaveBeenCalledWith('target', 'shared-model', 'model_selection');

    useProviderStore.getState().selectReasoningEffort('low');
    useProviderStore.getState().selectProviderModel('target', 'shared-model');
    expect(useProviderStore.getState().selectedReasoningEffort).toBe('low');
  });

  it('rejects stale model choices from disabled or disconnected providers and disabled models', async () => {
    const { useProviderStore } = await loadProviderStore();
    const refresh = mock(async () => []);
    const context = mock(async () => []);
    const provider = { id: 'target', name: 'Target', providerType: 'openai', baseUrl: 'http://localhost/v1',
      isEnabled: true, isLocal: true, hasStoredApiKey: false };
    useProviderStore.setState({
      selectedProviderId: 'previous', selectedModelId: 'previous-model',
      providerConfigs: [provider, { ...provider, id: 'disabled', isEnabled: false },
        { ...provider, id: 'disconnected', isLocal: false }],
      modelsByProvider: Object.fromEntries(['target', 'disabled', 'disconnected'].map((id) => [id, [
        { id: 'shared-model', name: 'Shared model', provider_id: id },
        { id: 'hidden-model', name: 'Hidden model', provider_id: id, isEnabled: false },
      ]])),
      refreshModelsForProviderIfNeeded: refresh,
      ensureSelectedModelContextMetadata: context,
    });
    for (const [providerId, modelId] of [['disabled', 'shared-model'], ['disconnected', 'shared-model'],
      ['missing', 'shared-model'], ['target', 'hidden-model'], ['target', 'missing-model']]) {
      useProviderStore.getState().selectProviderModel(providerId!, modelId!);
      expect(useProviderStore.getState().selectedProviderId).toBe('previous');
      expect(useProviderStore.getState().selectedModelId).toBe('previous-model');
    }
    expect(refresh).not.toHaveBeenCalled();
    expect(context).not.toHaveBeenCalled();
  });

  it('refreshes linked and local providers from the picker without opening the vault for other providers', async () => {
    const { useProviderStore } = await loadProviderStore();
    const refresh = mock(async (_id: string, _reason: string) => []);
    const remote = { id: 'key', name: 'API provider', providerType: 'openai' as const, baseUrl: 'https://example.test/v1',
      isEnabled: true, isLocal: false, hasStoredApiKey: true };
    useProviderStore.setState({
      providerConfigs: [
        remote,
        { ...remote, id: 'key-loaded', apiKeyLoaded: true, apiKey: 'test-key' },
        { ...remote, id: 'local', isLocal: true },
        { ...remote, id: 'chatgpt', providerType: 'chatgpt', authStatus: 'authenticated' },
        { ...remote, id: 'disconnected', providerType: 'chatgpt', authStatus: 'unauthenticated' },
        { ...remote, id: 'disabled', isEnabled: false, isLocal: true },
      ],
      refreshModelsForProviderIfNeeded: refresh,
    });

    await useProviderStore.getState().refreshModelPickerCatalog();

    expect(refresh.mock.calls).toEqual([
      ['key-loaded', 'model_picker'], ['local', 'model_picker'], ['chatgpt', 'model_picker'],
    ]);
  });

  it('keeps the picker usable when a shared boot refresh is cancelled', async () => {
    const { useProviderStore } = await loadProviderStore();
    const lifecycle = createLifecycleScope();
    const scan = Promise.withResolvers<never[]>();
    const cached = { id: 'cached', name: 'Cached model', provider_id: 'local-demo', isEnabled: true };
    useProviderStore.setState({
      providerConfigs: [{
        id: 'local-demo', name: 'Local provider', providerType: 'openai', baseUrl: 'http://localhost:9000/v1',
        isEnabled: true, isLocal: true,
      }],
      modelsByProvider: { 'local-demo': [cached] },
      scanModelsForProvider: () => scan.promise,
    });
    const boot = useProviderStore.getState()
      .refreshModelsForProviderIfNeeded('local-demo', 'boot', lifecycle).catch((error: unknown) => error);
    const picker = useProviderStore.getState().refreshModelPickerCatalog();

    lifecycle.stop();
    scan.reject(new Error('Scan cancelled'));

    expect(await boot).toMatchObject({ name: 'LifecycleStoppedError' });
    await expect(picker).resolves.toBeUndefined();
    expect(useProviderStore.getState().modelsByProvider['local-demo']).toEqual([cached]);
  });

  it('lets manual refresh bypass the provider selection cooldown', async () => {
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: true,
          apiKey: 'test-api-key',
          isEnabled: true,
          isLocal: false,
        },
      ],
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-cached',
            name: 'GPT Cached',
            provider_id: 'provider-openai',
            isEnabled: true,
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .refreshModelsForProviderIfNeeded('provider-openai', 'provider_selection');
    await providerStore.useProviderStore
      .getState()
      .refreshModelsForProviderIfNeeded('provider-openai', 'manual');

    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent provider model refreshes', async () => {
    let resolveProbe!: () => void;
    probeModelsEndpointMock.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveProbe = () =>
            resolve({
              success: true,
              status: 'reachable',
              source: 'models_endpoint',
              message: 'Connected! Found 0 models.',
              models: [],
            });
        })
    );
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: true,
          apiKey: 'test-api-key',
          isEnabled: true,
          isLocal: false,
        },
      ],
      modelsByProvider: {},
    });

    const firstRefresh = providerStore.useProviderStore
      .getState()
      .refreshModelsForProviderIfNeeded('provider-openai', 'manual');
    const secondRefresh = providerStore.useProviderStore
      .getState()
      .refreshModelsForProviderIfNeeded('provider-openai', 'manual');

    await flushAsyncWork();
    expect(probeModelsEndpointMock).toHaveBeenCalledTimes(1);
    resolveProbe();
    await Promise.all([firstRefresh, secondRefresh]);
  });

  it('selects the first enabled model when refresh removes the selected model', async () => {
    (probeModelsEndpointMock as unknown as {
      mockImplementationOnce: (implementation: () => Promise<unknown>) => void;
    }).mockImplementationOnce(async () => ({
      success: true,
      status: 'reachable',
      source: 'models_endpoint',
      message: 'Connected! Found 1 model.',
      models: [{ id: 'gpt-fresh', name: 'GPT Fresh' }],
    }));
    upsertProviderModelsMock.mockImplementationOnce(async () => [
      dbModel('provider-openai', 'gpt-fresh'),
    ] as never[]);
    const providerStore = await loadProviderStore();
    providerStore.useProviderStore.setState({
      providerConfigs: [
        {
          id: 'provider-openai',
          name: 'OpenAI',
          providerType: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          hasStoredApiKey: true,
          apiKeyLoaded: true,
          apiKey: 'test-api-key',
          isEnabled: true,
          isLocal: false,
        },
      ],
      selectedProviderId: 'provider-openai',
      selectedModelId: 'gpt-old',
      modelsByProvider: {
        'provider-openai': [
          {
            id: 'gpt-old',
            name: 'GPT Old',
            provider_id: 'provider-openai',
            isEnabled: true,
          },
        ],
      },
    });

    await providerStore.useProviderStore
      .getState()
      .refreshModelsForProviderIfNeeded('provider-openai', 'manual');

    expect(providerStore.useProviderStore.getState().selectedModelId).toBe('gpt-fresh');
  });

  it('applies fresh Copilot runtime status when download completes', async () => {
    const providerStore = await loadProviderStore();
    const completionStatus = makeCopilotStatus({
      ok: false,
      runtime_source: 'managed',
      runtime_status: 'ready',
      runtime_version: '1.0.12',
      auth_status: 'login_required',
      status_message: 'Connect GitHub Copilot to finish setup.',
      error_code: null,
      error_message: null,
    });

    aiDownloadCopilotRuntimeMock.mockImplementation(
      async ({ requestId, providerId }: { requestId: string; providerId?: string }) => {
        emitTauriEvent('ai:copilot-download-complete', {
          request_id: requestId,
          provider_id: providerId ?? 'copilot',
          runtime_version: '1.0.12',
          runtime_source: 'managed',
          status: completionStatus,
        });
      }
    );

    providerStore.useProviderStore.setState({
      providerConfigs: [copilotProviderConfig],
      providers: [copilotProvider],
      copilotStatusByProvider: {
        copilot: makeCopilotStatus(),
      },
      copilotDownloadStateByProvider: {},
      providerReachabilityById: {},
      authErrorsByProvider: {},
      connectionStatus: {},
    });

    await providerStore.useProviderStore.getState().startCopilotRuntimeDownload('copilot');

    const state = providerStore.useProviderStore.getState();
    expect(state.copilotDownloadStateByProvider.copilot).toBeUndefined();
    expect(state.copilotStatusByProvider.copilot).toMatchObject({
      runtime_status: 'ready',
      auth_status: 'login_required',
      runtime_source: 'managed',
    });
    expect(state.providerConfigs[0]).toMatchObject({
      id: 'copilot',
      authStatus: 'login_required',
    });
    expect(state.connectionStatus.copilot).toBe('offline');
    expect(aiGetCopilotStatusMock).not.toHaveBeenCalled();
    expect(listProviderModelsMock).not.toHaveBeenCalled();
    expect(aiSyncProviderModelsMock).not.toHaveBeenCalled();
  });

  it('uses completion status instead of a stale Copilot status check and syncs models when connected', async () => {
    const providerStore = await loadProviderStore();
    const completionStatus = makeCopilotStatus({
      ok: true,
      runtime_source: 'managed',
      runtime_status: 'ready',
      runtime_version: '1.0.12',
      auth_status: 'connected',
      auth_source: 'oauth',
      account_label: 'octo@example.com',
      status_message: 'GitHub Copilot connected.',
      error_code: null,
      error_message: null,
    });

    aiGetCopilotStatusMock.mockImplementation(async () =>
      makeCopilotStatus({
        runtime_status: 'missing',
        auth_status: 'error',
        error_code: 'runtime_missing',
      })
    );
    aiDownloadCopilotRuntimeMock.mockImplementation(
      async ({ requestId, providerId }: { requestId: string; providerId?: string }) => {
        emitTauriEvent('ai:copilot-download-complete', {
          request_id: requestId,
          provider_id: providerId ?? 'copilot',
          runtime_version: '1.0.12',
          runtime_source: 'managed',
          status: completionStatus,
        });
      }
    );

    providerStore.useProviderStore.setState({
      providerConfigs: [copilotProviderConfig],
      providers: [copilotProvider],
      copilotStatusByProvider: {
        copilot: makeCopilotStatus(),
      },
      copilotDownloadStateByProvider: {},
      providerReachabilityById: {},
      authErrorsByProvider: {},
      connectionStatus: {},
      modelsByProvider: {},
    });

    await providerStore.useProviderStore.getState().startCopilotRuntimeDownload('copilot');

    const state = providerStore.useProviderStore.getState();
    expect(aiGetCopilotStatusMock).not.toHaveBeenCalled();
    expect(listProviderModelsMock).toHaveBeenCalledWith('copilot');
    expect(aiSyncProviderModelsMock).toHaveBeenCalledWith('copilot');
    expect(state.copilotDownloadStateByProvider.copilot).toBeUndefined();
    expect(state.copilotStatusByProvider.copilot).toMatchObject({
      runtime_status: 'ready',
      auth_status: 'connected',
      account_label: 'octo@example.com',
    });
    expect(state.providerConfigs[0]).toMatchObject({
      id: 'copilot',
      authStatus: 'connected',
      authSource: 'oauth',
      accountLabel: 'octo@example.com',
    });
    expect(state.connectionStatus.copilot).toBe('online');
  });
});
