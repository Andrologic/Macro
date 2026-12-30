import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import type React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AIModel, ProviderConfig } from '../../../../types';

let importCounter = 0;
let liveProviderStore: typeof import('../../../../stores/useProviderStore').useProviderStore | undefined;
let notifySuccess: ReturnType<typeof mock>;
let notifyError: ReturnType<typeof mock>;
let setModelEnabledMock: ReturnType<typeof mock>;
let setAllModelsEnabledMock: ReturnType<typeof mock>;
let providerSettings: Record<string, { filterFreeModels: boolean }> = {};
let providerConfigs: ProviderConfig[];
let modelsByProvider: Record<string, AIModel[]>;
let metadataModelConfigListeners: Set<(value: unknown) => void>;
let loadMetadataModelConfigMock: ReturnType<typeof mock>;
let saveMetadataModelConfigMock: ReturnType<typeof mock>;
let addManualModelMock: ReturnType<typeof mock>;
let updateManualModelMock: ReturnType<typeof mock>;
let listProviderCatalogModelsMock: ReturnType<typeof mock>;
let scanMock: ReturnType<typeof mock>;
let refreshCatalogMock: ReturnType<typeof mock>;
let refreshLoadedCatalogMock: ReturnType<typeof mock>;
let catalogStatus: {
  lastFetchedAt: string | null;
  source: 'cache' | 'network' | 'snapshot';
  stale: boolean;
  error: string | null;
};
let catalogStatusListeners: Set<(status: typeof catalogStatus) => void>;
let settingsSearchQuery: string;
const translate = (key: string, fallback?: string, values?: Record<string, unknown>) =>
  (fallback ?? key).replace(/{{(\w+)}}/g, (token, name) => String(values?.[name] ?? token));

const provider = (id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id,
  name: id === 'provider-a' ? 'Provider A' : 'Provider B',
  providerType: 'openai',
  baseUrl: `https://${id}.example.test/v1`,
  hasStoredApiKey: true,
  isEnabled: true,
  isLocal: false,
  ...overrides,
});

const model = (providerId: string, id: string, overrides: Partial<AIModel> = {}): AIModel => ({
  id,
  name: id === 'model-a' ? 'Model A' : 'Model B',
  provider_id: providerId,
  isEnabled: true,
  ...overrides,
});

const loadModelsSettings = async () => {
  mock.restore();

  mock.module('react-i18next', () => ({
    useTranslation: () => ({
      t: translate,
    }),
    initReactI18next: {
      type: '3rdParty',
      init: () => undefined,
    },
  }));

  mock.module('../../../../stores/useProviderStore', () => ({
    providerHasCredentials: (provider: ProviderConfig) =>
      !!provider.isEnabled && (provider.authStatus === 'authenticated' || !!provider.isLocal || !!provider.apiKey || !!provider.hasStoredApiKey),
    useProviderStore: liveProviderStore ?? (() => ({
      providerConfigs,
      modelsByProvider,
      providerSettingsById: providerSettings,
      setProviderModelEnabled: setModelEnabledMock,
      setAllProviderModelsEnabled: setAllModelsEnabledMock,
      addManualModel: addManualModelMock,
      updateManualModel: updateManualModelMock,
      deleteManualModel: mock(async () => undefined),
      resetProviderModelContextOverflowLimit: mock(async () => undefined),
      setProviderModelContextWindowOverride: mock(async () => undefined),
      updateProviderSettings: mock(async () => undefined),
      scanModelsForProviderWithResult: scanMock,
      refreshLoadedModelContextCatalog: refreshLoadedCatalogMock,
      getAvailableReasoningEfforts: () => [],
    })),
  }));

  mock.module('../../../../services/modelContextCatalog', () => ({
    MODELS_DEV_URL: 'https://models.dev/api.json',
    MODEL_CONTEXT_CATALOG_TTL_MS: 300_000,
    listProviderCatalogModels: (params: unknown) => listProviderCatalogModelsMock(params),
    lookupModelContextCatalogLimit: () => null,
    lookupModelReasoningCatalogCapability: () => null,
    getModelContextCatalogStatus: () => catalogStatus,
    subscribeModelContextCatalogStatus: (listener: (status: typeof catalogStatus) => void) => {
      catalogStatusListeners.add(listener);
      return () => catalogStatusListeners.delete(listener);
    },
    refreshModelContextCatalog: (params: unknown) => refreshCatalogMock(params),
  }));

  mock.module('../../../../services/metadataModelPreference', () => ({
    loadMetadataModelConfig: () => loadMetadataModelConfigMock(),
    saveMetadataModelConfig: (value: unknown) => saveMetadataModelConfigMock(value),
    subscribeMetadataModelConfig: (listener: (value: unknown) => void) => {
      metadataModelConfigListeners.add(listener);
      return () => metadataModelConfigListeners.delete(listener);
    },
  }));

  mock.module('../../../ui/Icon', () => ({
    Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  }));

  mock.module('../../../ui/Button', () => ({
    Button: ({
      children,
      onClick,
      disabled,
      type = 'button',
      isLoading: _isLoading,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & { isLoading?: boolean }) => (
      <button type={type} onClick={onClick} disabled={disabled} {...props}>
        {children}
      </button>
    ),
  }));

  mock.module('../../../ui/Input', () => ({
    Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  }));

  mock.module('../../../ui/Switch', () => ({
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: {
      checked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      'aria-label'?: string;
    }) => (
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
        {...props}
      />
    ),
  }));

  mock.module('../../../ui/ConfirmPromptModal', () => ({
    ConfirmPromptModal: () => null,
  }));

  mock.module('../../../ui/toastService', () => ({
    notify: {
      success: notifySuccess,
      error: notifyError,
    },
  }));

  mock.module('../../../../utils/cn', () => ({
    cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(' '),
  }));

  mock.module('../../search/SettingsSearch', () => ({
    useSettingsSearch: () => ({
      query: settingsSearchQuery,
      setQuery: () => undefined,
      matches: (...values: Array<string | false | null | undefined>) => {
        const query = settingsSearchQuery.toLowerCase();
        return !query || values.filter(Boolean).join(' ').toLowerCase().includes(query);
      },
    }),
    SettingsCollectionHeader: ({ action }: { action?: React.ReactNode }) => <div>{action}</div>,
    SettingsSearchEmpty: ({ message }: { message?: React.ReactNode }) => (
      <div>{message ?? 'No matching models'}</div>
    ),
  }));

  importCounter += 1;
  return import(`./ModelsSettings.tsx?test=${importCounter}`);
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

describe('ModelsSettings metadata model config', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    liveProviderStore = undefined;
    notifySuccess = mock(() => undefined);
    notifyError = mock(() => undefined);
    setModelEnabledMock = mock(async () => undefined);
    setAllModelsEnabledMock = mock(async () => undefined);
    providerSettings = {};
    providerConfigs = [provider('provider-a'), provider('provider-b')];
    modelsByProvider = {
      'provider-a': [model('provider-a', 'model-a')],
      'provider-b': [model('provider-b', 'model-b')],
    };
    metadataModelConfigListeners = new Set();
    catalogStatusListeners = new Set();
    loadMetadataModelConfigMock = mock(async () => {
      const persisted = window.localStorage.getItem('macro_metadataModelConfig');
      if (persisted !== null) return JSON.parse(persisted);
      const legacy = window.localStorage.getItem('macro_smartCommitModelConfig');
      if (legacy !== null) {
        window.localStorage.setItem('macro_metadataModelConfig', legacy);
        return JSON.parse(legacy);
      }
      return null;
    });
    saveMetadataModelConfigMock = mock(async (value: unknown) => {
      window.localStorage.setItem('macro_metadataModelConfig', JSON.stringify(value));
      for (const listener of metadataModelConfigListeners) {
        listener(value);
      }
      return value;
    });
    listProviderCatalogModelsMock = mock((params: { providerId: string }) => params.providerId === 'provider-a'
      ? [{ id: 'vision-plus', name: 'Visual Assistant' }, { id: 'text-mini', name: 'Writing Studio' }]
      : [{ id: 'foreign-model', name: 'Foreign Model' }]);
    addManualModelMock = mock(async () => undefined);
    updateManualModelMock = mock(async () => undefined);
    catalogStatus = {
      lastFetchedAt: null,
      source: 'snapshot',
      stale: true,
      error: null,
    };
    scanMock = mock(async () => ({ status: 'success', models: [] }));
    refreshCatalogMock = mock(async () => ({
      lastFetchedAt: '2026-09-05T08:00:00.000Z',
      source: 'network' as const,
      stale: false,
      error: null,
    }));
    refreshLoadedCatalogMock = mock(async () => undefined);
    window.localStorage.clear();
    settingsSearchQuery = '';
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    mock.restore();
    window.localStorage.clear();
  });

  it('notifies the actual ChatGPT sync rejection and only reports success after retry', async () => {
    const ipc = await import('../../../../services/tauriIpc');
    const message = 'No verified ChatGPT model catalog. Retry model sync.';
    const sync = mock(async () => { throw { message }; });
    mock.module('../../../../services/tauriIpc', () => ({
      ...ipc,
      isTauriAvailable: () => true,
      aiSyncProviderModels: sync,
      listProviderModels: async () => [],
    }));
    const actual = await import(`../../../../stores/useProviderStore.ts?settings-sync=${++importCounter}`);
    liveProviderStore = actual.useProviderStore;
    liveProviderStore!.setState({
      providerConfigs: [provider('chatgpt', { providerType: 'chatgpt', authStatus: 'authenticated' })],
      modelsByProvider: {},
      loadProviderConfigs: async () => undefined,
      refreshLoadedModelContextCatalog: async () => undefined,
    });
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });
    const syncButton = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Sync');
    expect(syncButton).toBeDefined();
    expect(syncButton!.disabled).toBe(false);
    await act(async () => { syncButton!.click(); await flush(); });
    expect(sync).toHaveBeenCalledWith('chatgpt');
    expect(notifyError).toHaveBeenCalledWith(message);
    expect(notifySuccess).not.toHaveBeenCalled();
    expect(liveProviderStore!.getState().lastError).toBe(message);
    sync.mockImplementationOnce(async () => [] as never);
    await act(async () => { syncButton!.click(); await flush(); });
    expect(notifySuccess).toHaveBeenCalledWith('Models refreshed');
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(liveProviderStore!.getState().lastError).toBeNull();
  });

  it('keeps cancelled scans silent and reports endpoint errors with cached models', async () => {
    providerConfigs = [provider('provider-a')];
    const cached = modelsByProvider['provider-a'];
    scanMock.mockResolvedValueOnce({ status: 'cancelled', models: cached })
      .mockResolvedValueOnce({ status: 'error', message: 'Unavailable', fallback: cached });
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });
    const sync = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Sync',
    )!;
    await act(async () => { sync.click(); await flush(); });
    expect(scanMock).toHaveBeenCalledWith('provider-a');
    expect(notifyError).not.toHaveBeenCalled();
    expect(notifySuccess).not.toHaveBeenCalled();
    await act(async () => { sync.click(); await flush(); });
    expect(notifyError).toHaveBeenCalledWith('Unavailable');
    expect(notifySuccess).not.toHaveBeenCalled();
  });

  it('registers the manual model menu with Dialog and preserves keyboard focus', async () => {
    providerConfigs = [provider('provider-a')];
    modelsByProvider = { 'provider-a': [model('provider-a', 'model-a', { isManual: true })] };
    const { ModelsSettings } = await loadModelsSettings();
    const { Dialog } = await import('../../../ui/Dialog');
    const close = mock(() => undefined);
    await act(async () => {
      root = createRoot(container!);
      root.render(<Dialog title="Settings" onClose={close}><ModelsSettings /></Dialog>);
      await flush();
    });
    const trigger = document.body.querySelector<HTMLButtonElement>('button[title="Model actions"]')!;
    const press = async (key: string, shiftKey = false) => {
      const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
      await act(async () => document.activeElement!.dispatchEvent(event));
      return event;
    };
    trigger.focus();
    await act(async () => trigger.click());
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
    const [editAction, deleteAction] = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(menu.hasAttribute('inert')).toBe(false);
    expect(menu.getAttribute('aria-hidden')).not.toBe('true');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(editAction);
    // Happy DOM has no native Tab default. Check Dialog's interception first,
    // then apply the browser's next/previous DOM focus step when not prevented.
    expect((await press('Tab')).defaultPrevented).toBe(false);
    await act(async () => deleteAction.focus());
    expect(document.activeElement).toBe(deleteAction);
    expect((await press('Tab', true)).defaultPrevented).toBe(false);
    await act(async () => editAction.focus());
    expect(document.activeElement).toBe(editAction);
    await press('ArrowDown');
    expect(document.activeElement).toBe(deleteAction);
    await press('ArrowUp');
    expect(document.activeElement).toBe(editAction);
    await press('Escape');
    expect(close).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await press('Escape');
    expect(close).toHaveBeenCalledTimes(1);

    await act(async () => trigger.click());
    await press('ArrowDown');
    // The registered portal's last action participates in the dialog Tab loop.
    expect((await press('Tab')).defaultPrevented).toBe(true);
    expect(document.body.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it('migrates and repairs a dedicated legacy commit model before rendering selects', async () => {
    window.localStorage.setItem(
      'macro_smartCommitModelConfig',
      JSON.stringify({
        mode: 'dedicated',
        providerId: 'provider-a',
        modelId: 'model-b',
        reasoningEffort: null,
      })
    );
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    const selects = Array.from(container!.querySelectorAll<HTMLSelectElement>('#metadata-generation-model-settings select'));
    const providerSelect = selects.find((select) =>
      Array.from(select.options).some((option) => option.value === 'provider-a')
    );
    const modelSelect = selects.find((select) =>
      Array.from(select.options).some((option) => option.value === 'model-a')
    );

    expect(providerSelect?.value).toBe('provider-a');
    expect(modelSelect?.value).toBe('model-a');
    expect(container!.querySelector('#metadata-generation-model-settings')).toBeDefined();
    expect(container!.querySelector('[data-settings-section="metadata-generation"]')).toBeDefined();
    expect(container!.textContent).toContain('Titles, summaries and commits');
    expect(Array.from(modelSelect?.options ?? []).map((option) => option.value)).toContain('model-a');
    expect(Array.from(modelSelect?.options ?? []).map((option) => option.value)).not.toContain('model-b');
    expect(window.localStorage.getItem('macro_metadataModelConfig')).toContain('provider-a');
  });

  it('falls back to conversation when no dedicated provider has credentials', async () => {
    providerConfigs = [
      provider('provider-a', { hasStoredApiKey: false, apiKey: '', isLocal: false }),
    ];
    window.localStorage.setItem(
      'macro_metadataModelConfig',
      JSON.stringify({
        mode: 'dedicated',
        providerId: 'provider-a',
        modelId: 'model-a',
        reasoningEffort: null,
      })
    );
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    expect(container!.querySelector('[aria-pressed="true"]')?.textContent).toBe('Chat model');
    const persisted = JSON.parse(window.localStorage.getItem('macro_metadataModelConfig') ?? 'null');
    expect(persisted).toEqual({ mode: 'conversation' });
  });

  it('allows a dedicated metadata model when the first provider has no enabled models', async () => {
    modelsByProvider['provider-a'] = [model('provider-a', 'model-a', { isEnabled: false })];
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });
    const button = container!.querySelectorAll<HTMLButtonElement>('#metadata-generation-model-settings button')[1];
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); await flush(); });
    expect(JSON.parse(window.localStorage.getItem('macro_metadataModelConfig') ?? 'null')).toEqual({
      mode: 'dedicated', providerId: 'provider-b', modelId: 'model-b', reasoningEffort: null,
    });
    expect(container!.querySelector('#metadata-generation-model-settings option[value="provider-a"]')).toBeNull();
    expect(container!.querySelector('#metadata-generation-model-settings option[value="provider-b"]')).not.toBeNull();
  });

  it('enables reasoning selection for dedicated metadata models with loaded efforts', async () => {
    modelsByProvider = {
      'provider-a': [
        model('provider-a', 'model-a', {
          reasoningEfforts: ['low', 'medium', 'high'],
          defaultReasoningEffort: 'medium',
        }),
      ],
      'provider-b': [model('provider-b', 'model-b')],
    };
    window.localStorage.setItem(
      'macro_metadataModelConfig',
      JSON.stringify({
        mode: 'dedicated',
        providerId: 'provider-a',
        modelId: 'model-a',
        reasoningEffort: null,
      })
    );
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    const reasoningSelect = Array.from(container!.querySelectorAll('select'))
      .find((select) =>
        Array.from(select.options).some((option) => option.value === 'high')
      );
    expect(reasoningSelect).toBeDefined();
    expect(reasoningSelect?.disabled).toBe(false);
    expect(Array.from(reasoningSelect?.options ?? []).map((option) => option.value)).toEqual([
      '',
      'low',
      'medium',
      'high',
    ]);

    await act(async () => {
      reasoningSelect!.value = 'high';
      reasoningSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
    });

    const persisted = JSON.parse(window.localStorage.getItem('macro_metadataModelConfig') ?? 'null');
    expect(persisted).toEqual({
      mode: 'dedicated',
      providerId: 'provider-a',
      modelId: 'model-a',
      reasoningEffort: 'high',
    });
  });

  it('greys out reasoning selection when the dedicated model has no supported efforts', async () => {
    window.localStorage.setItem(
      'macro_metadataModelConfig',
      JSON.stringify({
        mode: 'dedicated',
        providerId: 'provider-a',
        modelId: 'model-a',
        reasoningEffort: null,
      })
    );
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    const reasoningSelect = container!.querySelector<HTMLSelectElement>(
      'select[aria-label="Reasoning"]'
    );
    expect(reasoningSelect?.disabled).toBe(true);
    expect(reasoningSelect?.className).toContain('disabled:cursor-not-allowed');
    expect(container!.textContent).toContain('Not supported by this model');
  });

  it('shows compact context window metadata for models', async () => {
    modelsByProvider = {
      'provider-a': [
        model('provider-a', 'model-a', {
          contextWindowTokens: 32_768,
          contextWindowSource: 'user_override',
        }),
      ],
      'provider-b': [model('provider-b', 'model-b')],
    };
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    expect(container!.textContent).toContain('Context');
    expect(container!.textContent).toContain('33k');
    expect(container!.textContent).toContain('Set');
    expect(container!.textContent).toContain('Edit');
  });

  it('searches the provider catalog by ID and name and selects with the keyboard without saving', async () => {
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });
    act(() => Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add Model')?.click());
    const input = container!.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const name = container!.querySelector<HTMLInputElement>('input[placeholder="e.g. GPT-4o Mini"]')!;
    act(() => setInputValue(input, 'vision'));
    expect(container!.querySelector('[role="listbox"]')?.textContent).toContain('Visual Assistant');
    expect(container!.querySelector('[role="listbox"]')?.textContent).not.toContain('foreign-model');
    act(() => setInputValue(input, 'writing'));
    expect(container!.querySelectorAll('[role="option"]').length).toBe(1);
    expect(container!.querySelector('[role="option"]')?.textContent).toContain('text-mini');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(container!.querySelector('[role="option"]')?.getAttribute('aria-selected')).toBe('true');
    expect(document.getElementById(input.getAttribute('aria-activedescendant')!)?.textContent).toContain('Writing Studio');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(input.value).toBe('text-mini');
    expect(name.value).toBe('Writing Studio');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(addManualModelMock).not.toHaveBeenCalled();
    expect(refreshCatalogMock).not.toHaveBeenCalled();
    expect(listProviderCatalogModelsMock).toHaveBeenCalledWith({
      providerId: 'provider-a', providerType: 'openai', baseUrl: 'https://provider-a.example.test/v1',
    });
    act(() => setInputValue(input, 'vision'));
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(container!.querySelector('[role="listbox"]')).toBeNull();
  });

  it('consumes Escape for open catalog suggestions before the surrounding Dialog closes', async () => {
    const { ModelsSettings } = await loadModelsSettings();
    const { Dialog } = await import('../../../ui/Dialog');
    const closeDialog = mock(() => undefined);
    await act(async () => {
      root = createRoot(container!);
      root.render(<Dialog title="Settings" onClose={closeDialog}><ModelsSettings /></Dialog>);
      await flush();
    });
    act(() => Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add Model')?.click());
    const input = document.body.querySelector<HTMLInputElement>('[role="combobox"]')!;
    act(() => setInputValue(input, 'vision'));
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    expect(document.body.textContent).toContain('Add Custom Model');
    expect(input.value).toBe('vision');
    expect(closeDialog).not.toHaveBeenCalled();
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(closeDialog).toHaveBeenCalledTimes(1);
  });

  it('discards the highlighted suggestion after tabbing away and back', async () => {
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });
    act(() => Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add Model')?.click());
    const input = container!.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const name = container!.querySelector<HTMLInputElement>('input[placeholder="e.g. GPT-4o Mini"]')!;
    const press = (key: string, shiftKey = false) => {
      const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event;
    };
    act(() => input.focus());
    act(() => setInputValue(input, 'vision'));
    press('ArrowDown');
    expect(input.hasAttribute('aria-activedescendant')).toBe(true);

    // Happy DOM requires manually applying the default Tab focus movement.
    expect(press('Tab').defaultPrevented).toBe(false);
    act(() => name.focus());
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(press('Tab', true).defaultPrevented).toBe(false);
    act(() => input.focus());
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    press('Enter');
    expect(input.value).toBe('vision');
    expect(name.value).toBe('');
  });

  it('clears an automatic catalog name when replacing the suggested ID with a free ID', async () => {
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });
    act(() => Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add Model')?.click());
    const input = container!.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const name = container!.querySelector<HTMLInputElement>('input[placeholder="e.g. GPT-4o Mini"]')!;
    act(() => setInputValue(input, 'vision'));
    act(() => container!.querySelector<HTMLButtonElement>('[role="option"]')?.click());
    expect(name.value).toBe('Visual Assistant');
    act(() => setInputValue(input, 'private-model'));
    expect(name.value).toBe('');
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('div.fixed button'))
        .find((button) => button.textContent?.trim() === 'Add Model')?.click();
      await flush();
    });
    expect(addManualModelMock).toHaveBeenCalledWith('provider-a', 'private-model', 'private-model', null);
  });

  it('preserves a custom name on suggestion selection and saves a free model ID only on confirmation', async () => {
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });
    act(() => Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add Model')?.click());
    const input = container!.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const name = container!.querySelector<HTMLInputElement>('input[placeholder="e.g. GPT-4o Mini"]')!;
    act(() => { setInputValue(name, 'My personal name'); setInputValue(input, 'vision'); });
    act(() => container!.querySelector<HTMLButtonElement>('[role="option"]')?.click());
    expect(input.value).toBe('vision-plus');
    expect(name.value).toBe('My personal name');
    act(() => setInputValue(input, 'unknown-private-model'));
    expect(container!.querySelector('[role="listbox"]')).toBeNull();
    expect(addManualModelMock).not.toHaveBeenCalled();
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('div.fixed button'))
        .find((button) => button.textContent?.trim() === 'Add Model')?.click();
      await flush();
    });
    expect(addManualModelMock).toHaveBeenCalledWith('provider-a', 'unknown-private-model', 'My personal name', null);
  });

  it('saves ordered standard and custom reasoning levels for a manual model', async () => {
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    const addModelButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add Model');
    act(() => addModelButton?.click());

    const inputs = Array.from(container!.querySelectorAll<HTMLInputElement>('input'));
    const modelIdInput = inputs.find((input) => input.placeholder === 'e.g. gpt-4o-mini');
    const configurableSwitch = inputs.find(
      (input) => input.getAttribute('aria-label') === 'Configurable reasoning'
    );
    await act(async () => {
      setInputValue(modelIdInput!, 'custom-reasoner');
      configurableSwitch!.click();
    });

    const lowCheckbox = Array.from(container!.querySelectorAll<HTMLInputElement>('input'))
      .find((input) => input.parentElement?.textContent?.trim() === 'Low');
    act(() => lowCheckbox?.click());

    const customInput = container!.querySelector<HTMLInputElement>('input[placeholder="e.g. ultra"]');
    await act(async () => {
      setInputValue(customInput!, 'ultra');
    });
    const addCustomButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add');
    act(() => addCustomButton?.click());

    const defaultSelect = container!.querySelector<HTMLSelectElement>(
      'select[aria-label="Default level"]'
    );
    await act(async () => {
      defaultSelect!.value = 'ultra';
      defaultSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const manualModelModal = container!.querySelector<HTMLDivElement>('div.fixed');
    const saveButton = Array.from(manualModelModal!.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add Model');
    await act(async () => {
      saveButton?.click();
      await flush();
    });

    expect(addManualModelMock).toHaveBeenCalledWith('provider-a', 'custom-reasoner', 'custom-reasoner', {
      reasoningEfforts: ['low', 'ultra'],
      defaultReasoningEffort: 'ultra',
    });
  });

  it('prefills a manual reasoning override and keeps an unknown level exact', async () => {
    modelsByProvider = {
      'provider-a': [
        model('provider-a', 'model-a', {
          isManual: true,
          reasoningCapability: {
            reasoningEfforts: ['medium', 'vendor-max'],
            defaultReasoningEffort: 'vendor-max',
            transportMode: 'openai_effort',
            configurable: true,
            source: 'manual_override',
          },
        }),
      ],
      'provider-b': [model('provider-b', 'model-b')],
    };
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    const actionsButton = container!.querySelector<HTMLButtonElement>('button[title="Model actions"]');
    act(() => actionsButton?.click());
    const editButton = document.body.querySelector<HTMLButtonElement>('[role="menu"] button');
    act(() => editButton?.click());

    const defaultSelect = container!.querySelector<HTMLSelectElement>(
      'select[aria-label="Default level"]'
    );
    expect(defaultSelect?.value).toBe('vendor-max');
    expect(Array.from(defaultSelect?.options ?? []).map((option) => option.value)).toEqual([
      'medium',
      'vendor-max',
    ]);
    expect(container!.textContent).toContain('vendor-max');
  });

  it('keeps a single bulk write for an unfiltered provider and counts only changes', async () => {
    providerConfigs = [provider('provider-a')];
    modelsByProvider = { 'provider-a': [
      model('provider-a', 'alpha'),
      model('provider-a', 'beta'),
      model('provider-a', 'inactive', { isEnabled: false }),
    ] };
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => { root = createRoot(container!); root.render(<ModelsSettings />); await flush(); });
    const disable = Array.from(container!.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Disable All (2)')!;
    await act(async () => { disable.click(); await flush(); });
    expect(setAllModelsEnabledMock.mock.calls).toEqual([['provider-a', false]]);
    expect(setModelEnabledMock).not.toHaveBeenCalled();
  });

  it('targets only visible models whose enabled state changes, for search and free filters', async () => {
    providerConfigs = [provider('provider-a', { providerType: 'openrouter' })];
    providerSettings = { 'provider-a': { filterFreeModels: true } };
    modelsByProvider = { 'provider-a': [
      model('provider-a', 'alpha', { name: 'Match Alpha', isFree: true, isEnabled: true }),
      model('provider-a', 'beta', { name: 'Match Beta', isFree: true, isEnabled: false }),
      model('provider-a', 'paid', { name: 'Match Paid', isFree: false, isEnabled: true }),
      model('provider-a', 'other', { name: 'Other', isFree: true, isEnabled: true }),
    ] };
    settingsSearchQuery = 'match';
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => { root = createRoot(container!); root.render(<ModelsSettings />); await flush(); });
    const buttons = Array.from(container!.querySelectorAll('button'));
    const enable = buttons.find((button) => button.textContent?.trim() === 'Enable All (1)')!;
    const disable = buttons.find((button) => button.textContent?.trim() === 'Disable All (1)')!;
    expect(enable).toBeDefined();
    expect(disable).toBeDefined();
    await act(async () => { enable.click(); await flush(); });
    await act(async () => { disable.click(); await flush(); });
    expect(setAllModelsEnabledMock).not.toHaveBeenCalled();
    expect(setModelEnabledMock.mock.calls).toEqual([
      ['provider-a', 'beta', true],
      ['provider-a', 'alpha', false],
    ]);
  });

  it('locks a pending bulk operation and preserves models excluded by search', async () => {
    providerConfigs = [provider('provider-a')];
    modelsByProvider = { 'provider-a': [
      model('provider-a', 'alpha', { name: 'Match Alpha' }),
      model('provider-a', 'beta', { name: 'Match Beta' }),
      model('provider-a', 'other', { name: 'Other' }),
    ] };
    settingsSearchQuery = 'match';
    let finish!: () => void;
    setModelEnabledMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => { root = createRoot(container!); root.render(<ModelsSettings />); await flush(); });
    const disable = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Disable All (2)')!;
    await act(async () => { disable.click(); await flush(); });
    expect(disable.disabled).toBe(true);
    await act(async () => { disable.click(); finish(); await flush(); });
    expect(setModelEnabledMock.mock.calls).toEqual([
      ['provider-a', 'alpha', false],
      ['provider-a', 'beta', false],
    ]);
  });

  it('continues after a filtered failure and retries only the failed model once', async () => {
    providerConfigs = [provider('provider-a')];
    modelsByProvider = { 'provider-a': [
      model('provider-a', 'match-alpha'),
      model('provider-a', 'match-beta'),
      model('provider-a', 'match-gamma'),
      model('provider-a', 'other'),
    ] };
    settingsSearchQuery = 'match';
    setModelEnabledMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('busy'));
    const { ModelsSettings } = await loadModelsSettings();
    const render = async () => act(async () => { root!.render(<ModelsSettings />); await flush(); });
    const button = (label: string) => Array.from(container!.querySelectorAll('button'))
      .find((item) => item.textContent?.trim() === label);
    root = createRoot(container!);
    await render();
    await act(async () => { button('Disable All (3)')!.click(); await flush(); });
    expect(setModelEnabledMock.mock.calls).toEqual([
      ['provider-a', 'match-alpha', false],
      ['provider-a', 'match-beta', false],
      ['provider-a', 'match-gamma', false],
    ]);
    expect(container!.textContent).toContain('Disabled 2 of 3. Failed: 1.');
    settingsSearchQuery = 'alpha';
    await render();
    expect(button('Retry (1)')).toBeUndefined();
    settingsSearchQuery = '';
    await render();
    const retry = button('Retry (1)')!;
    await act(async () => { retry.click(); retry.click(); await flush(); });
    expect(setAllModelsEnabledMock).not.toHaveBeenCalled();
    expect(setModelEnabledMock.mock.calls.slice(3)).toEqual([['provider-a', 'match-beta', false]]);
    expect(container!.textContent).toContain('Disabled 3 of 3. Failed: 0.');
    expect(button('Retry (1)')).toBeUndefined();
  });

  it('keeps hidden failures available when retrying a narrower search', async () => {
    providerConfigs = [provider('provider-a')];
    modelsByProvider = { 'provider-a': [
      model('provider-a', 'match-alpha', { isEnabled: false }),
      model('provider-a', 'match-beta', { isEnabled: false }),
    ] };
    settingsSearchQuery = 'match';
    setModelEnabledMock.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'));
    const { ModelsSettings } = await loadModelsSettings();
    root = createRoot(container!);
    const click = async (label: string) => {
      await act(async () => { root!.render(<ModelsSettings />); await flush(); });
      const button = Array.from(container!.querySelectorAll('button'))
        .find((item) => item.textContent?.trim() === label)!;
      await act(async () => { button.click(); await flush(); });
    };
    await click('Enable All (2)');
    expect(container!.textContent).toContain('Enabled 0 of 2. Failed: 2.');
    settingsSearchQuery = 'alpha';
    await click('Retry (1)');
    expect(container!.textContent).toContain('Enabled 1 of 2. Failed: 1.');
    settingsSearchQuery = 'match';
    await click('Retry (1)');
    expect(setModelEnabledMock.mock.calls.slice(2)).toEqual([
      ['provider-a', 'match-alpha', true],
      ['provider-a', 'match-beta', true],
    ]);
    expect(container!.textContent).toContain('Enabled 2 of 2. Failed: 0.');
  });

  it('filters providers and models with the shared page search', async () => {
    modelsByProvider = {
      'provider-a': [model('provider-a', 'alpha-model', { name: 'Alpha Model' })],
      'provider-b': [model('provider-b', 'beta-model', { name: 'Beta Model' })],
    };
    settingsSearchQuery = 'beta-model';
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    expect(container!.textContent).toContain('Provider B');
    expect(container!.textContent).toContain('Beta Model');
    expect(container!.querySelector('section[aria-label="Provider A"]')).toBeNull();
    expect(container!.querySelector('section[aria-label="Provider B"]')).not.toBeNull();
    expect(container!.textContent).toContain('Titles, summaries and commits');
  });

  it('keeps the free-only control accessible when it hides the only matching model', async () => {
    settingsSearchQuery = 'paid-only';
    providerConfigs = [provider('openrouter', { name: 'OpenRouter', providerType: 'openrouter' })];
    modelsByProvider = { openrouter: [model('openrouter', 'paid-only', { isFree: false })] };
    providerSettings = { openrouter: { filterFreeModels: true } };
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
    });
    expect(container!.querySelector<HTMLInputElement>('[aria-label="Free only"]')?.checked).toBe(true);
    expect(container!.textContent).toContain('No models match the current filter.');
    expect(container!.textContent).not.toContain('No models synced');
  });

  it('keeps disconnected providers accessible without mixing them into connected models', async () => {
    providerConfigs[1].hasStoredApiKey = false;
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
    });
    expect(container!.textContent).toContain('Model A');
    expect(container!.textContent).not.toContain('Model B');
    const filter = container!.querySelector<HTMLSelectElement>('select[aria-label="Filter by provider"]')!;
    await act(async () => {
      filter.value = 'provider-b';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const group = container!.querySelector('section[aria-label="Provider B"]');
    expect(group?.textContent).toContain('Model B');
    expect(group?.textContent).toContain('Add Model');
    expect(group?.textContent).not.toContain('Sync');
    expect(container!.textContent).not.toContain('Model A');
  });

  it('shows the shared empty state when nothing matches', async () => {
    settingsSearchQuery = 'no-such-setting';
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    expect(container!.textContent).toContain('No models match the current filter.');
    expect(container!.textContent).toContain('Titles, summaries and commits');
  });

  it('distinguishes a missing catalog sync and refreshes it from settings', async () => {
    const { ModelsSettings } = await loadModelsSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    expect(container!.textContent).toContain('Using the built-in catalog');
    const refreshButton = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Refresh catalog')
    );
    await act(async () => {
      refreshButton?.click();
      await flush();
    });

    expect(refreshCatalogMock).toHaveBeenCalledWith({ force: true });
    expect(refreshLoadedCatalogMock).toHaveBeenCalledWith(undefined);
    expect(container!.textContent).toContain('Catalog synchronized');
  });

  it('updates the visible catalog state after an external synchronization', async () => {
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });

    catalogStatus = {
      lastFetchedAt: new Date().toISOString(),
      source: 'network',
      stale: false,
      error: null,
    };
    await act(async () => {
      for (const listener of catalogStatusListeners) listener(catalogStatus);
      await flush();
    });

    expect(container!.textContent).toContain('Catalog synchronized');
    expect(container!.textContent).not.toContain('Using the built-in catalog');
  });

  it('keeps a forced synchronization error visible without refreshing the cached catalog', async () => {
    refreshCatalogMock.mockResolvedValueOnce({
      lastFetchedAt: '2026-09-05T08:00:00.000Z',
      source: 'cache',
      stale: true,
      error: 'Models.dev returned 503',
    });
    const { ModelsSettings } = await loadModelsSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ModelsSettings />);
      await flush();
    });
    const refreshButton = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Refresh catalog')
    );
    await act(async () => {
      refreshButton?.click();
      await flush();
    });

    expect(refreshLoadedCatalogMock).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('Latest catalog refresh failed: Models.dev returned 503');
  });
});
