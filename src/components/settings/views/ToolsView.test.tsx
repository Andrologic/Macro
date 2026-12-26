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

  it('offers a single sign-in action and waits for confirmation before removing a server', async () => {
    mcpServers.push({
      id: 'tasks', name: 'Tasks', status: 'degraded', description: 'Tasks',
      transport: { type: 'streamable_http', url: 'https://tasks.example.test/mcp' },
      authorization: { type: 'oauth' }, lastErrorCode: 'MCP_OAUTH_AUTHORIZATION_REQUIRED',
      lastError: 'Sign in', config: { enabled: true },
    });
    const { ToolsView } = await loadToolsView();
    await act(async () => root?.render(<ToolsView />));
    const buttons = (label: string, scope: ParentNode = container!) =>
      Array.from(scope.querySelectorAll('button')).filter(button => button.textContent === label);
    expect(buttons('Connect')).toHaveLength(1);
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
    await setValue('textarea[placeholder="ENV_NAME=value"]', 'API_TOKEN=secret-token');

    const addButton = Array.from(container?.querySelectorAll('button') ?? []).find((button) =>
      button.textContent?.includes('Add')
    );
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

    const envInput = container?.querySelector(
      'textarea[placeholder="ENV_NAME=value"]'
    ) as HTMLTextAreaElement | null;
    expect(envInput?.value).toContain('API_TOKEN=********');
    expect(envInput?.value).toContain('DEBUG=1');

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
    const transport = container!.querySelector('select') as HTMLSelectElement;
    await changeValue(transport, 'streamable_http');
    await changeValue(
      container!.querySelector('input[placeholder="https://example.com/mcp"]') as HTMLInputElement,
      'https://mcp.example.com/mcp'
    );
    const headers = Array.from(container!.querySelectorAll('textarea')).find((textarea) =>
      textarea.placeholder.includes('Authorization=Bearer token')
    )!;
    await changeValue(headers, 'Authorization=Bearer test-token');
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

    const addButton = Array.from(container!.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Add')
    )!;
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

    const headers = Array.from(container!.querySelectorAll('textarea')).find((textarea) =>
      textarea.placeholder.includes('Authorization=Bearer token')
    )!;
    expect(headers.value).toContain('Authorization=********');
    expect(headers.value).toContain('X-Tenant=tenant-a');
    expect(
      container!.querySelector(
        '#mcp-client-secret[placeholder="Leave blank to keep it"]'
      )
    ).toBeTruthy();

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
