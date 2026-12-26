import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import type { MCPServer } from '../../../types';
import { createRoot, type Root } from 'react-dom/client';

const loadPreferenceMock = mock(async (_key?: string): Promise<unknown> => 'automatic');
const loadSettingsMock = mock(async () => undefined);
const refreshMcpRuntimeSnapshotMock = mock(async () => undefined);
const toggleMcpServerMock = mock(() => undefined);
const upsertMcpServerMock = mock(async () => undefined);
const removeMcpServerMock = mock(async () => undefined);
const refreshMcpServerToolsMock = mock(async () => undefined);
const authorizeMcpServerMock = mock(async () => undefined);
const logoutMcpServerMock = mock(async () => undefined);
const storeMcpOAuthClientSecretMock = mock(async () =>
  'macro-secret://mcp-oauth-client/remote_mcp'
);
const deleteMcpOAuthClientSecretMock = mock(async () => undefined);

let importCounter = 0;
let providerState = {
  selectedSupportsNativeToolCalling: () => true,
};

let settingsError: string | null = null;
const mcpServers: Array<Omit<MCPServer, 'icon' | 'category'>> = [];

const loadToolsView = async () => {
  mock.restore();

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

  mock.module('../../../stores/useToolsStore', () => ({
    useToolsStore: () => ({
      internalTools: settingsError ? {} : { web_fetch: { id: 'web_fetch', name: 'Web Fetch' } },
      lastError: settingsError,
      mcpServers,
      loadSettings: loadSettingsMock,
      refreshMCPRuntimeSnapshot: refreshMcpRuntimeSnapshotMock,
      toggleMCPServer: toggleMcpServerMock,
      upsertMCPServer: upsertMcpServerMock,
      removeMCPServer: removeMcpServerMock,
      refreshMCPServerTools: refreshMcpServerToolsMock,
      authorizeMCPServer: authorizeMcpServerMock,
      logoutMCPServer: logoutMcpServerMock,
      storeMCPOAuthClientSecret: storeMcpOAuthClientSecretMock,
      deleteMCPOAuthClientSecret: deleteMcpOAuthClientSecretMock,
    }),
  }));

  mock.module('../../../stores/useProviderStore', () => ({
    useProviderStore: (selector?: (state: typeof providerState) => unknown) =>
      selector ? selector(providerState) : providerState,
  }));

  const actualPreferences = await import(
    `../../../services/preferences.ts?tools-view-test=${importCounter + 1}`
  );

  mock.module('../../../services/preferences', () => ({
    ...actualPreferences,
    loadPreference: (key: string) => loadPreferenceMock(key),
  }));

  mock.module('../../ui/Icon', () => ({
    Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  }));

  mock.module('../../ui/toastService', () => ({
    notify: {
      success: mock(() => undefined),
      error: mock(() => undefined),
      warning: mock(() => undefined),
      info: mock(() => undefined),
      actionRequired: mock(() => undefined),
      dismiss: mock(() => undefined),
    },
  }));

  importCounter += 1;
  const { SettingsSearchProvider } = await import('../search/SettingsSearch');
  const { ToolsView } = await import(`./ToolsView.tsx?test=${importCounter}`);
  return { ToolsView: () => <SettingsSearchProvider><ToolsView /></SettingsSearchProvider> };
};

describe('ToolsView', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  const search = async (value: string) => {
    const input = container!.querySelector<HTMLInputElement>('input[type=text]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  beforeEach(() => {
    settingsError = null;
    loadPreferenceMock.mockClear();
    loadPreferenceMock.mockImplementation(async () => 'automatic');
    loadSettingsMock.mockClear();
    refreshMcpRuntimeSnapshotMock.mockClear();
    toggleMcpServerMock.mockClear();
    upsertMcpServerMock.mockClear();
    removeMcpServerMock.mockClear();
    refreshMcpServerToolsMock.mockClear();
    authorizeMcpServerMock.mockClear();
    logoutMcpServerMock.mockClear();
    storeMcpOAuthClientSecretMock.mockClear();
    deleteMcpOAuthClientSecretMock.mockClear();
    mcpServers.length = 0;
    providerState = {
      selectedSupportsNativeToolCalling: () => true,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await Promise.resolve();
    });
    container?.remove();
    root = null;
    container = null;
    mock.restore();
  });

  it('opens MCP servers directly without tabs or global tool switches', async () => {
    const { ToolsView } = await loadToolsView();
    await act(async () => root?.render(<ToolsView />));

    expect(container!.querySelector('[role=tablist], [role=tab], [role=switch]')).toBeNull();
    expect(container!.textContent).not.toContain('Web Fetch');
    expect(container!.textContent).toContain('No MCP servers configured');
    expect(container!.textContent).toContain('Add MCP server');
    expect(loadSettingsMock).toHaveBeenCalledTimes(1);
    expect(refreshMcpRuntimeSnapshotMock).not.toHaveBeenCalled();
  });

  it('offers a retry instead of an empty catalog when settings fail to load', async () => {
    settingsError = 'Could not load configuration';
    const { ToolsView } = await loadToolsView();
    await act(async () => root?.render(<ToolsView />));

    const alert = container!.querySelector('[role=alert]')!;
    expect(alert.textContent).toContain(settingsError);
    expect(container!.textContent).not.toContain('Add MCP server');
    await act(async () => alert.querySelector('button')!.click());
    expect(loadSettingsMock).toHaveBeenCalledTimes(2);
  });

  it('finds a server by tool name and shows its catalog without exposing URL parameters', async () => {
    mcpServers.push({
      id: 'notes', name: 'Notes', description: 'Notes', status: 'online',
      transport: { type: 'streamable_http', url: 'https://notes.example.test/mcp?tenant=example' },
      tools: [{ id: 'lookup', serverId: 'notes', name: 'find_entry', description: 'Find an entry' }],
      config: { enabled: true },
    });
    const { ToolsView } = await loadToolsView();
    await act(async () => root?.render(<ToolsView />));
    await search('absent');
    expect(container!.textContent).toContain('No matching server or tool');
    await search('find_entry');
    expect(container!.textContent).toContain('notes.example.test');
    expect(container!.textContent).not.toContain('tenant=example');
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-haspopup=dialog]')!.click());
    expect(document.querySelector('[role=dialog]')?.textContent).toContain('Find an entry');
    expect(refreshMcpServerToolsMock).not.toHaveBeenCalled();
  });

  it('filters enabled servers needing attention and can check an offline OAuth server before signing in', async () => {
    mcpServers.push(
      { id: 'notes', name: 'Notes', description: 'Notes', status: 'online',
        transport: { type: 'stdio', command: '/opt/example/bin/node', args: ['private-argument'] },
        config: { enabled: true } },
      { id: 'disabled', name: 'Disabled', description: 'Disabled', transport: { type: 'stdio', command: 'npx' },
        status: 'offline', config: { enabled: false } },
      { id: 'tasks', name: 'Tasks', status: 'offline', description: 'Tasks',
        transport: { type: 'streamable_http', url: 'https://tasks.example.test/mcp' },
        authorization: { type: 'oauth' }, config: { enabled: true } },
    );
    const { ToolsView } = await loadToolsView();
    await act(async () => root?.render(<ToolsView />));
    expect(container!.textContent).not.toContain('Sign-in required');
    expect(container!.textContent).not.toContain('/opt/example');
    await search('private-argument');
    expect(container!.querySelector('li')).toBeNull();
    await search('node');
    expect(container!.querySelector('li')?.getAttribute('aria-label')).toBe('Notes');
    await search('');
    const attention = container!.querySelector<HTMLButtonElement>('[aria-pressed=false]')!;
    expect(attention.textContent).toContain('Needs attention (1)');
    await act(async () => attention.click());
    expect(container!.querySelectorAll('li')).toHaveLength(1);
    const row = container!.querySelector('li')!;
    expect(row.getAttribute('aria-label')).toBe('Tasks');
    let release!: () => void;
    const gate = new Promise<undefined>(resolve => { release = () => resolve(undefined); });
    refreshMcpServerToolsMock.mockImplementationOnce(() => gate);
    const check = Array.from(row.querySelectorAll('button')).find(b => b.textContent === 'Check')!;
    await act(async () => check.click());
    expect(row.textContent).toContain('Checking…');
    expect(check.disabled).toBe(true);
    expect(refreshMcpServerToolsMock).toHaveBeenCalledWith('tasks');
    expect(authorizeMcpServerMock).not.toHaveBeenCalled();
    await act(async () => release());
    expect(check.disabled).toBe(false);
  });

  it('offers a single sign-in action and waits for confirmation before removing a server', async () => {
    mcpServers.push({
      id: 'tasks', name: 'Tasks', status: 'degraded', description: 'Tasks',
      transport: { type: 'streamable_http', url: 'https://tasks.example.test/mcp' },
      authorization: { type: 'oauth' }, lastErrorCode: 'MCP_RUNTIME_AUTH_REQUIRED',
      lastError: 'Sign in', config: { enabled: true },
    });
    const { ToolsView } = await loadToolsView();
    await act(async () => root?.render(<ToolsView />));
    const buttons = (label: string, scope: ParentNode = container!) =>
      Array.from(scope.querySelectorAll('button')).filter(button => button.textContent === label);
    expect(buttons('Connect')).toHaveLength(1);
    expect(buttons('Check')).toHaveLength(0);
    await act(async () => buttons('Connect')[0].click());
    expect(authorizeMcpServerMock).toHaveBeenCalledWith('tasks');
    await act(async () => buttons('Edit')[0].click());
    await act(async () => buttons('Delete')[0].click());
    expect(removeMcpServerMock).not.toHaveBeenCalled();
    expect(logoutMcpServerMock).not.toHaveBeenCalled();
    await act(async () => buttons('Cancel', document.querySelector('[role=dialog]')!)[0].click());
    expect(removeMcpServerMock).not.toHaveBeenCalled();
    await act(async () => buttons('Delete')[0].click());
    await act(async () => buttons('Delete', document.querySelector('[role=dialog]')!)[0].click());
    expect(removeMcpServerMock).toHaveBeenCalledWith('tasks');
    expect(logoutMcpServerMock).toHaveBeenCalledWith('tasks');
  });

  it('shows MCP validation next to the first invalid field', async () => {
    const { ToolsView } = await loadToolsView();
    await act(async () => {
      root?.render(<ToolsView />);
      await Promise.resolve();
    });

    expect(container?.querySelector('#mcp-name')).toBeNull();
    await act(async () => {
      Array.from(container!.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Add MCP server')!.click();
    });
    const addButton = Array.from(container?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Add'
    );
    await act(async () => {
      addButton?.click();
      await Promise.resolve();
    });

    expect(upsertMcpServerMock).not.toHaveBeenCalled();
    expect(container?.textContent).toContain('Server name is required.');
    expect(document.activeElement).toBe(
      container?.querySelector('input[aria-invalid="true"]') ?? null
    );
  });

  it('keeps server configuration available when MCP calls are blocked', async () => {
    providerState = { selectedSupportsNativeToolCalling: () => false };
    loadPreferenceMock.mockImplementation(async () => 'strict');
    mcpServers.push({
      id: 'notes', name: 'Notes', description: 'Notes', status: 'online',
      transport: { type: 'stdio', command: 'notes' }, config: { enabled: true },
    });
    const { ToolsView } = await loadToolsView();
    await act(async () => root?.render(<ToolsView />));

    expect(container!.textContent).toContain('Select a compatible model to use MCP tools.');
    expect(container!.textContent).toContain('Strict mode blocks MCP tool calls.');
    expect(container!.querySelector<HTMLButtonElement>('[role=switch]')?.disabled).toBe(false);
    expect(refreshMcpRuntimeSnapshotMock).not.toHaveBeenCalled();
  });

  it('saves stdio MCP server configuration from the settings form', async () => {
    const { ToolsView } = await loadToolsView();

    await act(async () => {
      root?.render(<ToolsView />);
      await Promise.resolve();
    });

    expect(container?.querySelector('#mcp-name')).toBeNull();
    await act(async () => {
      Array.from(container!.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Add MCP server')!.click();
    });
    const setValue = async (selector: string, value: string) => {
      const input = container?.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
      expect(input).toBeTruthy();
      await act(async () => {
        const prototype =
          input instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value);
        input!.dispatchEvent(new Event('input', { bubbles: true }));
        input!.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
      });
    };

    await setValue('#mcp-name', 'Filesystem MCP');
    await setValue('#mcp-endpoint', 'npx');
    await setValue(
      '#mcp-args',
      '["-y","@modelcontextprotocol/server-filesystem","."]'
    );
    await act(async () => container!.querySelector<HTMLButtonElement>('button[aria-label="Add variable"]')!.click());
    await setValue('#mcp-key-0', 'API_TOKEN');
    await setValue('#mcp-value-0', 'secret-token');
    expect(container!.querySelector<HTMLInputElement>('#mcp-value-0')?.type).toBe('password');

    const addButton = container!.querySelector<HTMLButtonElement>('button[type=submit]');
    expect(addButton).toBeTruthy();

    await act(async () => {
      addButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(upsertMcpServerMock).toHaveBeenCalledTimes(1);
    const savedServer = (upsertMcpServerMock.mock.calls as unknown as Array<[any]>)[0]?.[0];
    expect(savedServer).toBeTruthy();
    expect(savedServer.id).toBe('filesystem_mcp');
    expect(savedServer.transport).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
      env: { API_TOKEN: 'secret-token' },
    });
    expect(savedServer.config.enabled).toBe(true);
  });

  it('masks existing MCP secrets in the editor while preserving stored references', async () => {
    mcpServers.push({
      id: 'secret_server',
      name: 'Secret Server',
      description: 'Custom MCP stdio server',
      status: 'online',
      transport: {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: {
          API_TOKEN: 'macro-secret://mcp-env/secret_server/API_TOKEN',
          DEBUG: '1',
        },
      },
      tools: [],
      config: { enabled: true },
      lastError: null,
      discoveredAt: null,
    });
    const { ToolsView } = await loadToolsView();

    await act(async () => {
      root?.render(<ToolsView />);
      await Promise.resolve();
    });

    const editButton = Array.from(container?.querySelectorAll('button[title="Edit"]') ?? [])[0];
    expect(editButton).toBeTruthy();
    await act(async () => {
      editButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(container!.querySelector<HTMLInputElement>('#mcp-key-0')?.value).toBe('API_TOKEN');
    expect(container!.querySelector<HTMLInputElement>('#mcp-value-0')?.value).toBe('');
    expect(container!.querySelector<HTMLInputElement>('#mcp-value-0')?.type).toBe('password');
    expect(container!.querySelector<HTMLInputElement>('#mcp-value-1')?.value).toBe('1');
    expect(container!.innerHTML).not.toContain('macro-secret://');

    const saveButton = Array.from(container?.querySelectorAll('button') ?? []).find((button) =>
      button.textContent?.includes('Save')
    );
    expect(saveButton).toBeTruthy();
    await act(async () => {
      saveButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const savedServer = (upsertMcpServerMock.mock.calls as unknown as Array<[any]>)[0]?.[0];
    expect(savedServer).toBeTruthy();
    expect(savedServer.transport.env.API_TOKEN).toBe(
      'macro-secret://mcp-env/secret_server/API_TOKEN'
    );
  });

  it('creates a stateless Streamable HTTP server with OAuth from settings', async () => {
    const { ToolsView } = await loadToolsView();
    await act(async () => {
      root?.render(<ToolsView />);
      await Promise.resolve();
    });

    expect(container?.querySelector('#mcp-name')).toBeNull();
    await act(async () => {
      Array.from(container!.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Add MCP server')!.click();
    });
    const changeValue = async (
      element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
      value: string
    ) => {
      await act(async () => {
        const prototype = Object.getPrototypeOf(element) as object;
        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
      });
    };

    await changeValue(
      container!.querySelector('#mcp-name') as HTMLInputElement,
      'Remote MCP'
    );
    await act(async () => container!.querySelector<HTMLButtonElement>('#mcp-transport button:last-child')!.click());
    await changeValue(
      container!.querySelector('input[placeholder="https://example.com/mcp"]') as HTMLInputElement,
      'https://mcp.example.com/mcp'
    );
    await act(async () => container!.querySelector<HTMLButtonElement>('button[aria-label="Add header"]')!.click());
    await changeValue(container!.querySelector<HTMLInputElement>('#mcp-key-0')!, 'Authorization');
    await changeValue(container!.querySelector<HTMLInputElement>('#mcp-value-0')!, 'Bearer test-token');
    const protocol = Array.from(container!.querySelectorAll('select')).find((select) =>
      Array.from(select.options).some((option) => option.value === 'modern')
    )!;
    await changeValue(protocol, 'modern');

    const oauthSwitch = Array.from(container!.querySelectorAll('label')).find((label) =>
      label.textContent?.includes('Use OAuth')
    )!.querySelector('[role=switch]')!;
    await act(async () => {
      oauthSwitch.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await changeValue(
      container!.querySelector(
        '#mcp-scopes'
      ) as HTMLInputElement,
      'tools.read tools.call'
    );
    expect(container!.querySelector('#mcp-client-id')).toBeNull();
    expect(container!.querySelector('#mcp-client-metadata')).toBeNull();
    await changeValue(container!.querySelector<HTMLSelectElement>('#mcp-registration')!, 'client');
    await changeValue(
      container!.querySelector(
        '#mcp-client-id'
      ) as HTMLInputElement,
      'macro-desktop'
    );
    await changeValue(
      container!.querySelector('#mcp-client-secret') as HTMLInputElement,
      'client-secret'
    );

    const addButton = container!.querySelector<HTMLButtonElement>('button[type=submit]')!;
    await act(async () => {
      addButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(upsertMcpServerMock).toHaveBeenCalledTimes(1);
    const savedServer = (upsertMcpServerMock.mock.calls as unknown as Array<[any]>)[0]?.[0];
    expect(savedServer.transport).toEqual({
      type: 'streamable_http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(savedServer.protocol).toEqual({ mode: 'modern' });
    expect(savedServer.authorization).toEqual({
      type: 'oauth',
      scopes: ['tools.read', 'tools.call'],
      clientId: 'macro-desktop',
      clientSecretRef: 'macro-secret://mcp-oauth-client/remote_mcp',
    });
    expect(storeMcpOAuthClientSecretMock).toHaveBeenCalledWith(
      'remote_mcp',
      'client-secret'
    );
  });

  it('validates pasted headers and only saves the selected OAuth registration method', async () => {
    mcpServers.push({
      id: 'tasks', name: 'Tasks', status: 'online', description: 'Tasks',
      transport: { type: 'streamable_http', url: 'https://tasks.example.test/mcp' },
      authorization: { type: 'oauth', clientId: 'old-client' }, config: { enabled: true },
    });
    const { ToolsView } = await loadToolsView();
    await act(async () => root?.render(<ToolsView />));
    const click = async (selector: string) => {
      await act(async () => container!.querySelector<HTMLButtonElement>(selector)!.click());
    };
    await click('button[title="Edit"]');
    await click('button[aria-label="Add header"]');
    const paste = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
      clipboardData: { getData: () => 'X-Project: Docs\nx-project=Notes' },
    });
    await act(async () => { container!.querySelector('#mcp-key-0')!.dispatchEvent(paste); });
    await click('button[type=submit]');
    expect(container!.textContent).toContain('This name is already in use.');
    expect(document.activeElement?.id).toBe('mcp-key-1');
    expect(upsertMcpServerMock).not.toHaveBeenCalled();
    await click('button[aria-label="Remove header · x-project"]');
    const registration = container!.querySelector<HTMLSelectElement>('#mcp-registration')!;
    await act(async () => {
      registration.value = 'metadata';
      registration.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container!.querySelector('#mcp-client-id')).toBeNull();
    await click('button[type=submit]');
    expect(document.activeElement?.id).toBe('mcp-client-metadata');
    expect(upsertMcpServerMock).not.toHaveBeenCalled();
    const input = container!.querySelector<HTMLInputElement>('#mcp-client-metadata')!;
    const clientMetadataUrl = 'https://client.example.test/metadata.json';
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, clientMetadataUrl);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('button[type=submit]');
    const server = (upsertMcpServerMock.mock.calls as unknown as Array<[MCPServer]>)[0][0];
    expect(server.authorization).toEqual({ type: 'oauth', scopes: [], clientMetadataUrl });
    expect(server.transport).toMatchObject({ headers: { 'X-Project': 'Docs' } });
  });

  it('preserves masked HTTP and OAuth secrets when an existing server is saved unchanged', async () => {
    mcpServers.push({
      id: 'remote_mcp',
      name: 'Remote MCP',
      description: 'Remote server',
      status: 'online',
      transport: {
        type: 'streamable_http',
        url: 'https://mcp.example.com/mcp',
        headers: {
          Authorization: 'macro-secret://mcp-env/remote_mcp/Authorization',
          'X-Tenant': 'tenant-a',
        },
      },
      protocol: { mode: 'modern' },
      authorization: {
        type: 'oauth',
        clientId: 'macro-desktop',
        clientSecretRef: 'macro-secret://mcp-oauth-client/remote_mcp',
        scopes: ['tools.read'],
      },
      tools: [],
      config: { enabled: true },
      lastError: null,
      discoveredAt: null,
    });
    const { ToolsView } = await loadToolsView();
    await act(async () => {
      root?.render(<ToolsView />);
      await Promise.resolve();
    });

    const editButton = container!.querySelector('button[title="Edit"]')!;
    await act(async () => {
      editButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(container!.querySelector<HTMLInputElement>('#mcp-key-0')?.value).toBe('Authorization');
    expect(container!.querySelector<HTMLInputElement>('#mcp-value-0')?.value).toBe('');
    expect(container!.querySelector<HTMLInputElement>('#mcp-value-0')?.type).toBe('password');
    expect(container!.querySelector<HTMLInputElement>('#mcp-value-1')?.value).toBe('tenant-a');
    expect(container!.querySelector<HTMLInputElement>('#mcp-client-secret')?.placeholder).toBe('Saved ••••');
    expect(container!.innerHTML).not.toContain('macro-secret://');

    const saveButton = Array.from(container!.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Save')
    )!;
    await act(async () => {
      saveButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const savedServer = (upsertMcpServerMock.mock.calls as unknown as Array<[any]>)[0]?.[0];
    expect(savedServer.transport.headers.Authorization).toBe(
      'macro-secret://mcp-env/remote_mcp/Authorization'
    );
    expect(savedServer.authorization.clientSecretRef).toBe(
      'macro-secret://mcp-oauth-client/remote_mcp'
    );
    expect(storeMcpOAuthClientSecretMock).not.toHaveBeenCalled();
    expect(deleteMcpOAuthClientSecretMock).not.toHaveBeenCalled();
  });
});
