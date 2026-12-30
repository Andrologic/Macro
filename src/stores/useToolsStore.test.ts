import { createLifecycleScope } from '../services/lifecycleScope';
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { BUILT_IN_TOOLS } from '../services/tools/builtInTools';
import type { MCPServer, Tool } from '../types';

const CHAT_TOOLBOX_IDS = [
  'web_fetch',
  'question',
  'request_secret',
  'read_file',
  'terminal_create_session',
];

const CHAT_RUNTIME_IDS = [
  ...CHAT_TOOLBOX_IDS,
  'terminal_run',
  'terminal_read',
  'terminal_kill',
];

const NON_CHAT_TOOLBOX_IDS = [
  'list',
  'read',
  'write',
  'edit',
  'delete',
  'glob',
  'grep',
  'git_status',
  'git_commit',
  'plan_create',
  'strategy_generate',
];

let importCounter = 0;

const buildToolSettings = (): Record<string, Tool> =>
  Object.fromEntries(
    BUILT_IN_TOOLS.map((tool) => [
      tool.id,
      {
        ...tool,
        config: { ...tool.config },
      },
    ]),
  );

type ModeSettings = Record<string, Record<string, boolean>>;

const loadUseToolsStore = async (config?: { modes: ModeSettings }) => {
  mock.restore();
  if (config) {
    mock.module('../services/configurationClient', () => ({ isConfigurationClientAvailable: () => true }));
    mock.module('../services/configDocuments', () => ({
      getEffectiveConfigDocument: async () => config,
      patchUserConfigTopLevel: async (_kind: string, _key: string, update: (value: ModeSettings) => ModeSettings) => {
        config.modes = update(config.modes);
      },
    }));
  }

  mock.module('../services', () => ({
    services: {
      getToolSettings: mock(async () => ({
        tools: buildToolSettings(),
      })),
      getMCPServerSettings: mock(async () => ({
        servers: {
          github: {
            id: 'github',
            name: 'GitHub',
            category: 'development',
            status: 'online',
            description: 'Connected MCP server',
            icon: 'server',
            config: { enabled: true },
          } satisfies MCPServer,
        },
      })),
      updateToolSettings: mock(async () => undefined),
      updateMCPServerSettings: mock(async () => undefined),
      mcpRuntimeGetSnapshot: mock(async () => ({
        generatedAt: '2026-09-05T20:00:00.000Z',
        servers: [],
      })),
      mcpRuntimeConnect: mock(async () => ({
        key: {
          serverId: 'github',
          projectId: null,
          projectIds: [],
          configGeneration: 1,
        },
        state: 'ready',
        protocolEra: 'legacy',
        negotiatedProtocolVersion: '2025-11-25',
      })),
      mcpRuntimeRefreshCatalog: mock(async () => ({
        key: {
          serverId: 'github',
          projectId: null,
          projectIds: [],
          configGeneration: 1,
        },
        tools: [
          {
            id: 'mcp__github__list_issues',
            serverId: 'github',
            name: 'list_issues',
            description: 'List issues',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      })),
      mcpRuntimeCallTool: mock(async () => ({ content: 'ok' })),
      mcpRuntimeCancelOperation: mock(async () => false),
    },
  }));

  importCounter += 1;
  return import(`./useToolsStore.ts?tools-store-test=${importCounter}`);
};

describe('useToolsStore chat toolbox policy', () => {
  it('does not load the next settings source after a revoked first read', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    const { services } = await import('../services');
    const scope = createLifecycleScope();
    let release!: () => void;
    const tools = services.getToolSettings as ReturnType<typeof mock>;
    tools.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { tools: buildToolSettings() };
    });
    const loading = useToolsStore.getState().loadSettings(scope).catch((error: unknown) => error);
    scope.stop();
    release();
    expect((await loading).name).toBe('LifecycleStoppedError');
    expect(useToolsStore.getState().internalTools).toEqual({});
    expect(useToolsStore.getState().lastError).toBeNull();
  });

  afterEach(() => {
    localStorage.clear();
    mock.restore();
  });

  it('shows only Chat policy tools in the Chat toolbox', async () => {
    const { useToolsStore } = await loadUseToolsStore();

    await useToolsStore.getState().loadSettings();

    const visibleChatToolIds = useToolsStore
      .getState()
      .getChatModeTools()
      .map((tool: Tool) => tool.id);

    expect(visibleChatToolIds).toEqual(CHAT_TOOLBOX_IDS);
    for (const toolId of NON_CHAT_TOOLBOX_IDS) {
      expect(visibleChatToolIds).not.toContain(toolId);
    }
    expect(visibleChatToolIds).not.toContain('mark_source_passage');
    expect(useToolsStore.getState().getEnabledChatToolIds('first')).not.toContain('read_sources');

    const enabledRuntimeIds = useToolsStore.getState().getEnabledChatToolIds('first');
    for (const toolId of CHAT_RUNTIME_IDS) {
      expect(enabledRuntimeIds).toContain(toolId);
    }
    for (const toolId of NON_CHAT_TOOLBOX_IDS) {
      expect(enabledRuntimeIds).not.toContain(toolId);
    }
  });

  it('keeps terminal runtime tools behind the single visible Terminal toggle', async () => {
    const { useToolsStore } = await loadUseToolsStore();

    await useToolsStore.getState().loadSettings();
    await useToolsStore.getState().toggleChatTool('terminal_create_session', 'first');

    for (const toolId of [
      'terminal_create_session',
      'terminal_run',
      'terminal_read',
      'terminal_kill',
    ]) {
      expect(useToolsStore.getState().isChatToolEnabled(toolId, 'first')).toBe(false);
      expect(useToolsStore.getState().isChatToolEnabled(toolId, 'other')).toBe(true);
    }

    await useToolsStore.getState().toggleChatTool('terminal_create_session', 'first');
    for (const toolId of [
      'terminal_create_session',
      'terminal_run',
      'terminal_read',
      'terminal_kill',
    ]) {
      expect(useToolsStore.getState().isChatToolEnabled(toolId, 'first')).toBe(true);
    }
  });

  it('restores independent Chat choices and never overrides global restrictions', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const tools = useToolsStore.getState();
    await Promise.all([tools.toggleChatTool('web_fetch', 'one'), tools.toggleChatTool('question', 'two')]);
    const reloaded = (await loadUseToolsStore()).useToolsStore;
    await reloaded.getState().loadSettings();
    const state = reloaded.getState();
    expect(state.getEnabledChatToolIds('one')).not.toContain('web_fetch');
    expect(state.getEnabledChatToolIds('one')).toContain('question');
    expect(state.getEnabledChatToolIds('two')).toContain('web_fetch');
    expect(state.getEnabledChatToolIds('two')).not.toContain('question');
    expect(state.getEnabledChatToolIds('new')).toContain('question');
    reloaded.setState({ chatToolStates: { ...state.chatToolStates, read_file: false } });
    await state.toggleChatTool('read_file', 'one');
    expect(state.getEnabledChatToolIds('one')).not.toContain('read_file');
    state.clearChatToolSettings(['one']);
    expect(state.getEnabledChatToolIds('one')).toContain('web_fetch');
    expect(state.getEnabledChatToolIds('two')).not.toContain('question');
    await state.toggleChatTool('question', 'two');
  });

  it('restores a legacy Chat opt-out explicitly while preserving other modes and local choices', async () => {
    const config: { modes: ModeSettings } = { modes: { Chat: { read_file: false, web_fetch: false }, Implement: { read_file: false } } };
    const { useToolsStore } = await loadUseToolsStore(config);
    const tools = useToolsStore.getState();
    await tools.loadSettings();
    expect(tools.isChatToolEnabled('read_file', 'one')).toBe(false);
    expect(useToolsStore.getState().legacyChatDisabledIds).toContain('read_file');
    await tools.toggleChatTool('question', 'one');
    await tools.restoreChatToolDefault('read_file');
    expect(config.modes).toEqual({ Chat: { web_fetch: false }, Implement: { read_file: false } });
    expect(tools.isChatToolEnabled('read_file', 'one')).toBe(true);
    expect(tools.isChatToolEnabled('question', 'one')).toBe(false);
    expect(tools.isChatToolEnabled('question', 'two')).toBe(true);
    expect(useToolsStore.getState().legacyChatDisabledIds).toEqual(['web_fetch']);
  });

  it('serializes rapid built-in tool toggles and persists both changes', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const { services } = await import('../services');
    const updateToolSettings = services.updateToolSettings as typeof services.updateToolSettings & {
      mockImplementationOnce: (implementation: typeof services.updateToolSettings) => void;
      mock: { calls: Array<[{ tools: Record<string, boolean> }]> };
    };
    let releaseFirstWrite: (() => void) | undefined;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    updateToolSettings.mockImplementationOnce(async () => firstWrite);

    const firstToggle = useToolsStore.getState().toggleTool('web_fetch');
    const secondToggle = useToolsStore.getState().toggleTool('question');
    await Promise.resolve();
    await Promise.resolve();

    expect(updateToolSettings.mock.calls).toHaveLength(1);
    releaseFirstWrite?.();
    await Promise.all([firstToggle, secondToggle]);

    expect(updateToolSettings.mock.calls).toHaveLength(2);
    expect(updateToolSettings.mock.calls[1]?.[0].tools).toMatchObject({
      web_fetch: false,
      question: false,
    });
    expect(useToolsStore.getState().isToolEnabled('web_fetch')).toBe(false);
    expect(useToolsStore.getState().isToolEnabled('question')).toBe(false);
  });

  it.each(['remove-success', 'remove-failure', 'disable-success', 'disable-failure', 'edit-success', 'edit-failure', 'other-success', 'other-failure'])('ignores a stale catalog after %s', async (scenario) => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const { services } = await import('../services');
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const original = services.mcpRuntimeRefreshCatalog;
    services.mcpRuntimeRefreshCatalog = mock(async (key) => {
      await gate;
      if (scenario.endsWith('failure')) throw new Error('Catalog unavailable');
      return original(key);
    });
    const refresh = useToolsStore.getState().refreshMCPServerTools('github');
    await Promise.resolve();
    const current = useToolsStore.getState().mcpServers[0]!;
    if (scenario.startsWith('remove')) await useToolsStore.getState().removeMCPServer('github');
    else if (scenario.startsWith('disable')) await useToolsStore.getState().toggleMCPServer('github');
    else await useToolsStore.getState().upsertMCPServer({ ...current,
      id: scenario.startsWith('other') ? 'other' : current.id,
      transport: { type: 'stdio', command: 'new-synthetic-command' },
    });
    const expectedServers = useToolsStore.getState().mcpServers;
    const saves = (services.updateMCPServerSettings as ReturnType<typeof mock>).mock.calls.length;
    finish();
    await refresh;
    expect(useToolsStore.getState().mcpServers).toEqual(expectedServers);
    expect((services.updateMCPServerSettings as ReturnType<typeof mock>).mock.calls.length).toBe(saves);
    expect(useToolsStore.getState().lastError).toBeNull();
    expect(useToolsStore.getState().saving).toBe(false);
  });

  it.each(['during', 'after'])('keeps the catalog when a status poll finishes %s a check', async timing => {
    const { useToolsStore } = await loadUseToolsStore();
    const { services } = await import('../services');
    await useToolsStore.getState().loadSettings();
    const server = useToolsStore.getState().mcpServers[0]!;
    useToolsStore.setState({ mcpServers: [server, { ...server, id: 'other' }] });
    const updatedAt = '2026-09-05T20:00:05.000Z';
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    services.mcpRuntimeGetSnapshot = mock(async () => {
      if (timing === 'after') await gate;
      return {
        generatedAt: updatedAt,
        servers: ['github', 'other'].map(serverId => ({
          key: { serverId, projectId: null, projectIds: [], configGeneration: 1 },
          status: 'failed' as const, updatedAt, lastError: 'Temporarily unavailable',
        })),
      };
    });
    const refresh = services.mcpRuntimeRefreshCatalog;
    let poll!: Promise<void>;
    services.mcpRuntimeRefreshCatalog = mock(async key => {
      poll = useToolsStore.getState().refreshMCPRuntimeSnapshot();
      if (timing === 'during') await poll;
      return refresh(key);
    });

    await useToolsStore.getState().refreshMCPServerTools('github');
    release();
    await poll;

    expect(useToolsStore.getState().getEnabledMCPToolIds()).toEqual(['mcp__github__list_issues']);
    expect(useToolsStore.getState().mcpServers).toMatchObject([{ status: 'online' }, { status: 'degraded' }]);
  });

  it('keeps the latest catalog when two refreshes finish in reverse order', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const { services } = await import('../services');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    services.mcpRuntimeRefreshCatalog = mock(async (key) => {
      const index = ++calls;
      if (index === 1) await gate;
      return { key, refreshedAt: 'synthetic', tools: [{
        id: `mcp__github__read_${index}`, serverId: 'github', name: `read_${index}`,
      }] };
    });
    const first = useToolsStore.getState().refreshMCPServerTools('github');
    await Promise.resolve();
    await useToolsStore.getState().refreshMCPServerTools('github');
    release();
    await first;
    expect(useToolsStore.getState().getEnabledMCPToolIds()).toEqual(['mcp__github__read_2']);
    expect(services.updateMCPServerSettings).not.toHaveBeenCalled();
    expect(useToolsStore.getState().saving).toBe(false);
  });

  it('keeps saving visible when an absent server is refreshed during another refresh', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const { services } = await import('../services');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = services.mcpRuntimeRefreshCatalog;
    services.mcpRuntimeRefreshCatalog = mock(async (key) => { await gate; return original(key); });
    const active = useToolsStore.getState().refreshMCPServerTools('github');
    await Promise.resolve();
    await useToolsStore.getState().refreshMCPServerTools('absent');
    expect(useToolsStore.getState().saving).toBe(true);
    release();
    await active;
    expect(useToolsStore.getState().saving).toBe(false);
  });

  it('merges concurrent catalogs for different servers without saving configuration', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const github = useToolsStore.getState().mcpServers[0]!;
    useToolsStore.setState({ mcpServers: [github, { ...github, id: 'other' }] });
    const { services } = await import('../services');
    services.mcpRuntimeConnect = mock(async ({ serverId }) => ({ key: {
      serverId, projectId: null, projectIds: [], configGeneration: 1,
    }, status: 'ready' as const, updatedAt: 'synthetic' }));
    services.mcpRuntimeRefreshCatalog = mock(async (key) => ({ key, tools: [{
      id: `mcp__${key.serverId}__read`, serverId: key.serverId, name: 'read',
    }], refreshedAt: 'synthetic' }));
    await Promise.all(['github', 'other'].map((id) => useToolsStore.getState().refreshMCPServerTools(id)));
    expect(useToolsStore.getState().getEnabledMCPToolIds()).toEqual(['mcp__github__read', 'mcp__other__read']);
    expect(services.updateMCPServerSettings).not.toHaveBeenCalled();
  });

  it.each(['status snapshot', 'connection edit'])('handles a pending MCP discovery during a %s', async (change) => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const { services } = await import('../services');
    const github = useToolsStore.getState().mcpServers[0]!;
    const transport = { type: 'streamable_http' as const, url: 'https://example.test/mcp' };
    useToolsStore.setState({ mcpServers: [{ ...github, transport }] });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const refresh = services.mcpRuntimeRefreshCatalog;
    services.mcpRuntimeRefreshCatalog = mock(async (key) => {
      started.resolve();
      await release.promise;
      return refresh(key);
    });

    const pending = useToolsStore.getState().refreshMCPServerTools(github.id);
    await started.promise;
    if (change === 'status snapshot') {
      services.mcpRuntimeGetSnapshot = mock(async () => ({
        generatedAt: 'synthetic',
        servers: [{
          key: { serverId: github.id, projectId: null, projectIds: [], configGeneration: 1 },
          status: 'reconnecting' as const, updatedAt: 'synthetic',
        }],
      }));
      // Polling skips the server being checked. Reloading the same settings
      // does apply the snapshot and must still preserve the pending catalog.
      await useToolsStore.getState().refreshMCPRuntimeSnapshot();
      expect(useToolsStore.getState().mcpServers[0]?.status).toBe('online');
      services.getMCPServerSettings = mock(async () => ({ servers: { github: { ...github, transport } } }));
      await useToolsStore.getState().loadSettings();
      expect(useToolsStore.getState().mcpServers[0]?.status).toBe('degraded');
    } else {
      await useToolsStore.getState().upsertMCPServer({
        ...github, transport: { ...transport, url: 'https://other.test/mcp' },
      });
    }
    release.resolve();
    await pending;

    const server = useToolsStore.getState().mcpServers[0]!;
    if (change === 'status snapshot') {
      expect(server.tools?.map((tool: Tool) => tool.id)).toEqual(['mcp__github__list_issues']);
      expect(server.status).toBe('online');
    } else {
      expect(server.tools).toEqual([]);
      expect(server.status).toBe('offline');
    }
    expect(useToolsStore.getState().saving).toBe(false);
  });

  it.each(['url', 'headers', 'oauth', 'rename'])('handles a discovered MCP catalog after a %s edit', async (edit) => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const { services } = await import('../services');
    const transport = { type: 'streamable_http' as const, url: 'https://example.test/mcp' };
    const authorization = { type: 'oauth' as const, clientId: 'original' };
    const github = useToolsStore.getState().mcpServers[0]!;
    useToolsStore.setState({ mcpServers: [{ ...github, transport, authorization }] });
    await useToolsStore.getState().refreshMCPServerTools(github.id);
    const discovered = useToolsStore.getState().mcpServers[0]!;
    expect(discovered.discoveredAt).toBeTruthy();
    const toolId = discovered.tools![0]!.id;

    await useToolsStore.getState().upsertMCPServer({
      ...discovered,
      name: 'Renamed',
      transport: {
        ...transport,
        url: edit === 'url' ? 'https://other.test/mcp' : transport.url,
        headers: edit === 'headers' ? { Authorization: 'changed' } : {},
      },
      protocol: { mode: 'auto' },
      authorization: { ...authorization, scopes: [], clientId: edit === 'oauth' ? 'changed' : 'original' },
    });

    const saved = useToolsStore.getState().mcpServers[0]!;
    expect(services.updateMCPServerSettings).toHaveBeenCalledWith({ servers: { github: saved } });
    expect(saved.tools).toEqual(edit === 'rename' ? discovered.tools : []);
    expect(saved.discoveredAt).toBe(edit === 'rename' ? discovered.discoveredAt : null);
    expect(Boolean(useToolsStore.getState().getMCPToolById(toolId))).toBe(edit === 'rename');
  });

  it('discovers and exposes enabled MCP tools by namespaced id', async () => {
    const { useToolsStore } = await loadUseToolsStore();

    await useToolsStore.getState().loadSettings();
    await useToolsStore.getState().refreshMCPServerTools('github');

    expect(useToolsStore.getState().getEnabledMCPToolIds()).toEqual([
      'mcp__github__list_issues',
    ]);
    await expect(
      useToolsStore.getState().callMCPTool('mcp__github__list_issues', {})
    ).resolves.toBe('ok');
  });

  it('propagates MCP tool protocol errors instead of returning a successful-looking result', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    await useToolsStore.getState().refreshMCPServerTools('github');

    const { services } = await import('../services');
    (services.mcpRuntimeCallTool as unknown as {
      mockResolvedValueOnce: (value: {
        content: string;
        isError: boolean;
        rawResult?: unknown;
      }) => void;
    }).mockResolvedValueOnce({
      content: 'Access denied by MCP server',
      isError: true,
      rawResult: { code: 'MCP_ACCESS_DENIED' },
    });

    await expect(
      useToolsStore.getState().callMCPTool('mcp__github__list_issues', {})
    ).rejects.toThrow('Access denied by MCP server');
    expect(useToolsStore.getState().mcpServers[0]?.status).toBe('online');
    expect(useToolsStore.getState().mcpServers[0]?.lastErrorCode).toBe('MCP_ACCESS_DENIED');

    (services.mcpRuntimeGetSnapshot as unknown as {
      mockResolvedValueOnce: (value: unknown) => void;
    }).mockResolvedValueOnce({
      generatedAt: '2026-09-05T20:00:05.000Z',
      servers: [{
        key: {
          serverId: 'github',
          projectId: null,
          projectIds: [],
          configGeneration: 1,
        },
        status: 'ready',
        lastErrorCode: null,
        lastError: null,
        updatedAt: '2026-09-05T20:00:04.000Z',
      }],
    });
    await useToolsStore.getState().refreshMCPRuntimeSnapshot();
    expect(useToolsStore.getState().mcpServers[0]?.lastErrorCode).toBe('MCP_ACCESS_DENIED');
  });

  it('degrades a server only when the persistent runtime reports a transport failure', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    await useToolsStore.getState().refreshMCPServerTools('github');

    const { services } = await import('../services');
    (services.mcpRuntimeCallTool as unknown as {
      mockRejectedValueOnce: (value: { code: string; message: string }) => void;
    }).mockRejectedValueOnce({
      code: 'MCP_RUNTIME_CALL_TOOL_FAILED',
      message: 'Transport closed',
    });

    const call = useToolsStore.getState().callMCPTool('mcp__github__list_issues', {});
    await expect(call).rejects.toMatchObject({
      code: 'MCP_RUNTIME_CALL_TOOL_FAILED',
      message: expect.stringContaining('Transport closed'),
    });
    expect(useToolsStore.getState().mcpServers[0]?.status).toBe('degraded');
    expect(useToolsStore.getState().mcpServers[0]?.lastErrorCode).toBe(
      'MCP_RUNTIME_CALL_TOOL_FAILED'
    );

    (services.mcpRuntimeGetSnapshot as unknown as {
      mockResolvedValueOnce: (value: unknown) => void;
    }).mockResolvedValueOnce({
      generatedAt: '2026-09-05T20:00:05.000Z',
      servers: [{
        key: {
          serverId: 'github',
          projectId: null,
          projectIds: [],
          configGeneration: 1,
        },
        status: 'ready',
        lastErrorCode: null,
        lastError: null,
        updatedAt: '2026-09-05T20:00:04.000Z',
      }],
    });
    await useToolsStore.getState().refreshMCPRuntimeSnapshot();
    expect(useToolsStore.getState().mcpServers[0]?.lastErrorCode).toBeNull();
  });

  it('hydrates autonomous runtime failures and their codes from the MCP snapshot', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const { services } = await import('../services');
    (services.mcpRuntimeGetSnapshot as unknown as {
      mockResolvedValueOnce: (value: unknown) => void;
    }).mockResolvedValueOnce({
      generatedAt: '2026-09-05T20:00:05.000Z',
      servers: [{
        key: {
          serverId: 'github',
          projectId: null,
          projectIds: [],
          configGeneration: 1,
        },
        status: 'failed',
        lastErrorCode: 'MCP_RUNTIME_RECONNECT_TIMEOUT',
        lastError: 'Reconnect circuit timed out',
        updatedAt: '2026-09-05T20:00:04.000Z',
      }],
    });

    await useToolsStore.getState().refreshMCPRuntimeSnapshot();

    expect(useToolsStore.getState().mcpServers[0]).toMatchObject({
      status: 'degraded',
      lastErrorCode: 'MCP_RUNTIME_RECONNECT_TIMEOUT',
      lastError: 'Reconnect circuit timed out',
    });
  });

  it('clears a recovered legacy runtime error even when its snapshot has no code', async () => {
    const { useToolsStore } = await loadUseToolsStore();
    await useToolsStore.getState().loadSettings();
    const { services } = await import('../services');
    const snapshotMock = services.mcpRuntimeGetSnapshot as unknown as {
      mockResolvedValueOnce: (value: unknown) => void;
    };
    const key = {
      serverId: 'github',
      projectId: null,
      projectIds: [],
      configGeneration: 1,
    };
    snapshotMock.mockResolvedValueOnce({
      generatedAt: '2026-09-05T20:00:05.000Z',
      servers: [{
        key,
        status: 'failed',
        lastError: 'Legacy reconnect failed',
        updatedAt: '2026-09-05T20:00:04.000Z',
      }],
    });
    await useToolsStore.getState().refreshMCPRuntimeSnapshot();
    expect(useToolsStore.getState().mcpServers[0]).toMatchObject({
      status: 'degraded',
      lastErrorCode: null,
      lastError: 'Legacy reconnect failed',
    });

    snapshotMock.mockResolvedValueOnce({
      generatedAt: '2026-09-05T20:00:07.000Z',
      servers: [{
        key,
        status: 'ready',
        updatedAt: '2026-09-05T20:00:06.000Z',
      }],
    });
    await useToolsStore.getState().refreshMCPRuntimeSnapshot();
    expect(useToolsStore.getState().mcpServers[0]).toMatchObject({
      status: 'online',
      lastErrorCode: null,
      lastError: null,
    });
  });
});
