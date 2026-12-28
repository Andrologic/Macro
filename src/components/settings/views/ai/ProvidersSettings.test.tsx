import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import type React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ExternalHarness, ExternalHarnessStatus } from '../../../../services/tauriIpc';

const probeMock = mock(async (id: ExternalHarness): Promise<ExternalHarnessStatus> => {
  if (id === 'codex') return { state: 'connected', email: 'agent@example.test' };
  if (id === 'claude-code') throw new Error('private probe failure');
  return { state: 'configured', integrations: ['OpenCode Go'] };
});
const updateProviderConfigMock = mock(
  async (_providerId: string, _updates: Record<string, unknown>) => undefined
);
const updateProviderSettingsMock = mock(async (
  _providerId: string,
  _updates: { copilotSendTimeoutMs?: number | null },
) => undefined);
const updateCopilotProviderMock = mock(async (
  _providerId: string,
  _updates: Record<string, unknown>,
  _copilotSendTimeoutMs: number,
) => undefined);
const createProviderConfigMock = mock(async () => undefined);
const testConnectionMock = mock(async () => ({ success: true, message: 'ok' }));

type ProviderType = 'copilot' | 'openai';

const makeProvider = (
  providerType: ProviderType,
  overrides: Partial<{
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    hasStoredApiKey: boolean;
    apiKeyLoaded: boolean;
    isEnabled: boolean;
    isLocal: boolean;
    authStatus: string | undefined;
  }> = {}
) => ({
  id: providerType,
  name: providerType === 'copilot' ? 'GitHub Copilot' : 'OpenAI Compatible',
  baseUrl: providerType === 'copilot' ? 'copilot://cli' : 'https://api.example.test/v1',
  apiKey: '',
  hasStoredApiKey: false,
  apiKeyLoaded: false,
  isEnabled: true,
  isLocal: false,
  providerType,
  authStatus: providerType === 'copilot' ? 'connected' : undefined,
  ...overrides,
});

let providerType: ProviderType = 'copilot';
let copilotTimeoutMs: number | null = 2_700_000;
let providerConfigsOverride: ReturnType<typeof makeProvider>[] | null = null;
let settingsSearchQuery = '';
let importCounter = 0;

const click = (element: Element) => {
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
};

const setInputValue = (input: HTMLInputElement, value: string) => {
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value'
  )?.set;
  valueSetter?.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
};

const setSelectValue = (select: HTMLSelectElement, value: string) => {
  const valueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLSelectElement.prototype,
    'value'
  )?.set;
  valueSetter?.call(select, value);
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
};

const loadProvidersSettings = async () => {
  mock.restore();

  mock.module('../../../../services/tauriIpc', () => ({
    aiExternalHarnessStatus: probeMock,
  }));

  mock.module('react-i18next', () => ({
    useTranslation: () => ({
      t: (
        _key: string,
        fallbackOrOptions?: string | { defaultValue?: string },
        maybeOptions?: { defaultValue?: string }
      ) => {
        if (typeof fallbackOrOptions === 'string') {
          return fallbackOrOptions;
        }

        return maybeOptions?.defaultValue ?? fallbackOrOptions?.defaultValue ?? _key;
      },
    }),
    initReactI18next: {
      type: '3rdParty',
      init: () => undefined,
    },
  }));

  mock.module('../../../../stores/useProviderStore', () => ({
    isLinkedProviderType: (value: string) => value === 'copilot' || value === 'chatgpt',
    providerHasCredentials: (provider: { isEnabled: boolean; isLocal: boolean; apiKey?: string; hasStoredApiKey: boolean }) =>
      provider.isEnabled && (provider.isLocal || !!provider.apiKey || provider.hasStoredApiKey),
    providerHasAuthSession: (provider: { authStatus?: string }) =>
      provider.authStatus === 'connected',
    useProviderStore: () => ({
      providerConfigs: providerConfigsOverride ?? [makeProvider(providerType)],
      providerReachabilityById: {},
      copilotStatusByProvider: {
        copilot: {
          runtime_status: 'ready',
          auth_status: 'connected',
          auth_source: 'oauth',
          account_label: 'alex-copilot',
        },
      },
      copilotDownloadStateByProvider: {},
      copilotAuthStateByProvider: {},
      providerSettingsById: {
        copilot: {
          providerId: 'copilot',
          filterFreeModels: false,
          copilotSendTimeoutMs: copilotTimeoutMs,
        },
      },
      updateProviderConfig: updateProviderConfigMock,
      updateProviderSettings: updateProviderSettingsMock,
      updateCopilotProvider: updateCopilotProviderMock,
      createProviderConfig: createProviderConfigMock,
      deleteProviderConfig: mock(async () => undefined),
      startChatGptAuth: mock(async () => undefined),
      startCopilotRuntimeDownload: mock(async () => undefined),
      cancelCopilotRuntimeDownload: mock(async () => undefined),
      startCopilotAuth: mock(async () => undefined),
      cancelCopilotAuth: mock(async () => undefined),
      authErrorsByProvider: {},
      disconnectProviderAuth: mock(async () => undefined),
      testConnection: testConnectionMock,
      resolveProviderApiKey: mock(async () => ''),
    }),
  }));

  mock.module('../../../ui/Icon', () => ({
    Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  }));

  mock.module('../../../ui/Button', () => ({
    Button: ({
      children,
      onClick,
      disabled,
      isLoading: _isLoading,
      type = 'button',
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & { isLoading?: boolean }) => (
      <button type={type} onClick={onClick} disabled={disabled} {...props}>
        {children}
      </button>
    ),
  }));

  mock.module('../../../ui/Input', () => ({
    Input: ({
      onChange,
      ...props
    }: React.InputHTMLAttributes<HTMLInputElement>) => (
      <input
        {...props}
        onChange={onChange}
        onInput={(event) => onChange?.(event as unknown as React.ChangeEvent<HTMLInputElement>)}
      />
    ),
  }));

  mock.module('../../../ui/Switch', () => ({
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: {
      checked: boolean;
      onCheckedChange: (value: boolean) => void;
    } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange'>) => (
      <input
        {...props}
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
    ),
  }));

  mock.module('../../../ui/ConfirmPromptModal', () => ({
    ConfirmPromptModal: () => null,
  }));

  mock.module('../../../ui/toastService', () => ({
    notify: {
      success: mock(() => undefined),
      error: mock(() => undefined),
    },
  }));

  mock.module('../../../../utils/cn', () => ({
    cn: (...values: Array<string | false | null | undefined>) =>
      values.filter(Boolean).join(' '),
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
      <div>{message ?? 'No matching providers'}</div>
    ),
  }));

  importCounter += 1;
  return import(`./ProvidersSettings.tsx?test=${importCounter}`);
};

describe('ProvidersSettings', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    probeMock.mockClear();
    updateProviderConfigMock.mockClear();
    updateProviderConfigMock.mockImplementation(async () => undefined);
    updateProviderSettingsMock.mockClear();
    updateProviderSettingsMock.mockImplementation(async () => undefined);
    updateCopilotProviderMock.mockClear();
    updateCopilotProviderMock.mockImplementation(async () => undefined);
    createProviderConfigMock.mockClear();
    testConnectionMock.mockClear();
    testConnectionMock.mockImplementation(async () => ({ success: true, message: 'ok' }));
    providerType = 'copilot';
    copilotTimeoutMs = 2_700_000;
    providerConfigsOverride = null;
    settingsSearchQuery = '';
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
    mock.restore();
  });

  it('requires a saved URL and discards results when the URL changes during a test', async () => {
    providerConfigsOverride = [makeProvider('openai', { hasStoredApiKey: true })];
    let resolveTest!: (result: { success: boolean; message: string }) => void;
    testConnectionMock.mockImplementationOnce(() => new Promise((resolve) => { resolveTest = resolve; }));
    const { ProvidersSettings } = await loadProvidersSettings();
    await act(async () => { root = createRoot(container!); root.render(<ProvidersSettings />); });
    await act(async () => click(Array.from(container!.querySelectorAll('button')).find((button) => button.textContent === 'Edit')!));
    const url = container!.querySelector<HTMLInputElement>('#provider-base-url')!;
    const test = container!.querySelector<HTMLButtonElement>('button[aria-label="Test Connection"]')!;
    await act(async () => { click(test); });
    await act(async () => { setInputValue(url, 'https://changed.example.test/v1'); });
    await act(async () => { resolveTest({ success: true, message: 'stale result' }); });
    expect(container!.textContent).not.toContain('stale result');
    await act(async () => { click(test); });
    expect(testConnectionMock).toHaveBeenCalledTimes(1);
    await act(async () => { setInputValue(url, 'https://api.example.test/v1'); click(test); });
    expect(testConnectionMock).toHaveBeenCalledTimes(2);
    expect(container!.textContent).toContain('ok');
    await act(async () => { setInputValue(url, 'https://changed.example.test/v1'); });
    expect(container!.textContent).not.toContain('ok');
  });

  it('checks external accounts only on demand and drops stale identities on refresh', async () => {
    const { ProvidersSettings } = await loadProvidersSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });
    expect(probeMock).not.toHaveBeenCalled();

    const tabs = container!.querySelectorAll('[role="tab"]');
    await act(async () => click(tabs[1]));
    expect(probeMock).toHaveBeenCalledTimes(3);
    expect(container!.textContent).toContain('agent@example.test');
    expect(container!.textContent).toContain('Status unavailable');
    expect(container!.textContent).not.toContain('private probe failure');
    expect(container!.textContent).toContain('OpenCode Go');
    expect(container!.querySelector('[aria-label="Add Provider"]')).toBeNull();

    probeMock.mockResolvedValueOnce({ state: 'signedOut' });
    const refresh = Array.from(container!.querySelectorAll('button')).find(
      button => button.textContent === 'Refresh'
    );
    await act(async () => click(refresh!));
    expect(probeMock).toHaveBeenCalledTimes(6);
    expect(container!.textContent).not.toContain('agent@example.test');
    expect(container!.textContent).toContain('Signed out');

    await act(async () => click(tabs[0]));
    expect(container!.querySelector('[aria-label="Add Provider"]')).toBeTruthy();
    expect(container!.textContent).not.toContain('OpenCode Go');
  });

  it('shows the timeout field for Copilot providers and saves minutes as milliseconds', async () => {
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });

    const editButton = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Edit'
    );
    expect(editButton).toBeTruthy();

    await act(async () => {
      click(editButton!);
    });

    expect(container!.textContent).toContain('Copilot response timeout');
    const timeoutInput = container!.querySelector('input[type="number"]') as HTMLInputElement;
    expect(timeoutInput.value).toBe('45');

    await act(async () => {
      setInputValue(timeoutInput, '2.4');
      click(
        Array.from(container!.querySelectorAll('button')).find(
          (button) => button.textContent === 'Save Provider'
        )!
      );
    });

    expect(updateCopilotProviderMock).toHaveBeenCalledWith(
      'copilot',
      expect.objectContaining({ baseUrl: 'copilot://cli', providerType: 'copilot' }),
      120_000,
    );
    expect(updateProviderSettingsMock).not.toHaveBeenCalled();
    expect(updateProviderConfigMock).not.toHaveBeenCalled();
  });

  it('keeps the Copilot editor open when the atomic save fails', async () => {
    updateCopilotProviderMock.mockImplementationOnce(async () => {
      throw new Error('provider write failed');
    });
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });
    await act(async () => {
      click(Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent === 'Edit'
      )!);
    });
    const timeoutInput = container!.querySelector('input[type="number"]') as HTMLInputElement;

    await act(async () => {
      setInputValue(timeoutInput, '2');
      click(Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent === 'Save Provider'
      )!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateCopilotProviderMock).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain('Save Provider');
  });

  it('does not show the timeout field for OpenAI-compatible providers', async () => {
    providerConfigsOverride = [makeProvider('openai', { hasStoredApiKey: true })];
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });

    const editButton = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Edit'
    );
    expect(editButton).toBeTruthy();

    await act(async () => {
      click(editButton!);
    });

    expect(container!.textContent).not.toContain('Copilot response timeout');
  });

  it('shows configured providers first and keeps the add action', async () => {
    providerConfigsOverride = [
      makeProvider('openai', {
        id: 'needs-key',
        name: 'Needs a key',
      }),
      makeProvider('openai', {
        id: 'ready',
        name: 'Ready provider',
        hasStoredApiKey: true,
      }),
    ];
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });

    const text = container!.textContent ?? '';
    expect(text).toContain('My connections');
    expect(text).toContain('Available providers');
    expect(text.indexOf('My connections')).toBeLessThan(
      text.indexOf('Available providers')
    );
    expect(text.indexOf('Ready provider')).toBeLessThan(text.indexOf('Needs a key'));

    const addButton = container!.querySelector<HTMLButtonElement>('button[aria-label="Add Provider"]');
    expect(addButton?.className).toContain('h-9');
    expect(addButton?.className).toContain('w-9');
    expect(container!.querySelector('input[aria-label="Search providers..."]')).toBeNull();
  });

  it('offers API key setup only for remote providers that need it', async () => {
    providerConfigsOverride = [
      makeProvider('openai', { id: 'local', name: 'Local', isLocal: true }),
      makeProvider('openai', { id: 'inactive', name: 'Inactive', isLocal: true, isEnabled: false }),
      makeProvider('openai', { id: 'remote', name: 'Remote' }),
    ];
    const { ProvidersSettings } = await loadProvidersSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });

    const local = container!.querySelector('[role="group"][aria-label="Local"]');
    expect(local?.textContent).toContain('Configured');
    expect(local?.textContent).not.toContain('Add API key');
    expect(container!.querySelector('[aria-label="Inactive"]')?.textContent).toContain('Disabled');
    expect(container!.querySelector('[aria-label="Inactive"]')?.textContent).not.toContain('Add API key');
    expect(container!.querySelector('[aria-label="Remote"] button')?.textContent).toBe('Add API key');
  });

  it('filters providers with the shared page search', async () => {
    providerConfigsOverride = [
      makeProvider('openai', { id: 'needs-key', name: 'Needs a key' }),
      makeProvider('openai', { id: 'ready', name: 'Ready provider', hasStoredApiKey: true }),
    ];
    settingsSearchQuery = 'needs';
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });

    expect(container!.textContent).not.toContain('My connections');
    expect(container!.textContent).toContain('Available providers');
    expect(container!.textContent).not.toContain('Ready provider');
  });

  it('names the provider form back action and returns to the list without saving', async () => {
    const { ProvidersSettings } = await loadProvidersSettings();
    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });
    const add = container!.querySelector<HTMLButtonElement>('button[aria-label="Add Provider"]')!;
    await act(async () => add.click());
    const back = container!.querySelector<HTMLButtonElement>('button[aria-label="Back to providers"]')!;
    expect(back).not.toBeNull();
    back.focus();
    expect(document.activeElement).toBe(back);
    await act(async () => back.click());
    expect(container!.querySelector('#provider-name')).toBeNull();
    expect(container!.querySelector('button[aria-label="Add Provider"]')).not.toBeNull();
    expect(createProviderConfigMock).not.toHaveBeenCalled();
  });

  it('keeps an empty provider draft open and focuses inline validation', async () => {
    providerConfigsOverride = [];
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });

    await act(async () => {
      click(Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Add Provider')
      )!);
    });
    expect(container!.querySelector<HTMLInputElement>('[placeholder="https://api.openai.com/v1"]')?.value)
      .toBe('https://api.openai.com/v1');
    expect(container!.querySelector<HTMLLabelElement>('label[for="provider-name"]')).not.toBeNull();
    expect(container!.querySelector<HTMLLabelElement>('label[for="provider-type"]')).not.toBeNull();
    expect(container!.querySelector<HTMLLabelElement>('label[for="provider-base-url"]')).not.toBeNull();
    expect(container!.querySelector<HTMLLabelElement>('label[for="provider-api-key"]')).not.toBeNull();
    await act(async () => {
      click(Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent === 'Save Provider'
      )!);
    });

    expect(createProviderConfigMock).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('Provider name is required.');
    expect(container!.textContent).not.toContain('Base URL is required.');
    expect(document.activeElement).toBe(container!.querySelector('input[aria-invalid="true"]'));
  });

  it('saves an API key without rendering a provider enabled switch', async () => {
    providerType = 'openai';
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });

    await act(async () => {
      click(
        Array.from(container!.querySelectorAll('button')).find(
          (button) => button.textContent === 'Add API key'
        )!
      );
    });

    expect(container!.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    const apiKeyInput = container!.querySelector('input[type="password"]') as HTMLInputElement;
    expect(document.activeElement).toBe(apiKeyInput);

    await act(async () => {
      setInputValue(apiKeyInput, 'new-api-key');
      click(
        Array.from(container!.querySelectorAll('button')).find(
          (button) => button.textContent === 'Save Provider'
        )!
      );
    });

    expect(updateProviderConfigMock).toHaveBeenCalledWith(
      'openai',
      expect.objectContaining({ apiKey: 'new-api-key' })
    );
    expect(updateProviderConfigMock.mock.calls[0]?.[1]).not.toHaveProperty('isEnabled');
  });

  it('resets the endpoint and local state when the provider type changes', async () => {
    providerConfigsOverride = [];
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });
    await act(async () => {
      click(Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Add Provider')
      )!);
    });

    const typeSelect = container!.querySelector<HTMLSelectElement>('select');
    const baseUrlInput = container!.querySelector<HTMLInputElement>(
      '[placeholder="https://api.openai.com/v1"]'
    );
    const localEndpointSwitch = container!.querySelector<HTMLInputElement>(
      '#provider-local-endpoint'
    );

    await act(async () => {
      setSelectValue(typeSelect!, 'ollama');
    });
    expect(baseUrlInput?.value).toBe('http://localhost:11434/v1');
    expect(localEndpointSwitch?.checked).toBe(true);
    expect(localEndpointSwitch?.disabled).toBe(true);

    await act(async () => {
      setSelectValue(typeSelect!, 'anthropic');
    });
    expect(baseUrlInput?.value).toBe('https://api.anthropic.com/v1');
    expect(localEndpointSwitch?.checked).toBe(false);
    expect(localEndpointSwitch?.disabled).toBe(false);
  });

  it('allows a generic provider running locally to use HTTP', async () => {
    providerConfigsOverride = [];
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });
    await act(async () => {
      click(Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('Add Provider')
      )!);
    });

    const textInputs = container!.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"]):not([type="password"])');
    const nameInput = textInputs[0];
    const baseUrlInput = textInputs[1];
    const localEndpointSwitch = container!.querySelector<HTMLInputElement>(
      '#provider-local-endpoint'
    );

    await act(async () => {
      setInputValue(nameInput, 'Local gateway');
      setInputValue(baseUrlInput, 'http://127.0.0.1:1234/v1');
      click(localEndpointSwitch!);
      click(Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent === 'Save Provider'
      )!);
    });

    expect(createProviderConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Local gateway',
        baseUrl: 'http://127.0.0.1:1234/v1',
        isLocal: true,
        providerType: 'openai',
      })
    );
  });

  it('shows the signed-in Copilot account with an icon-only refresh action', async () => {
    const { ProvidersSettings } = await loadProvidersSettings();

    await act(async () => {
      root = createRoot(container!);
      root.render(<ProvidersSettings />);
    });

    const copilot = container!.querySelector('[role="group"][aria-label="GitHub Copilot"]');
    expect(copilot?.textContent).toContain('alex-copilot');
    expect(copilot?.textContent).toContain('Connected');
    expect(copilot?.textContent).not.toContain('Sign in');
    expect(container!.textContent).not.toContain('Re-check status');
    expect(
      container!.querySelector('button[aria-label="Re-check status"] [data-icon="refresh-cw"]')
    ).toBeTruthy();
  });
});
