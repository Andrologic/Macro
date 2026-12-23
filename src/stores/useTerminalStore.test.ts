import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

type TerminalTabDto = {
  id: string;
  kind: string;
  task_id: string | null;
  project_id: string;
  project_name: string;
  mount_name: string;
  workspace_path: string;
  cwd: string;
  title: string;
  status: string;
  snapshot: string;
  last_command: string | null;
  last_exit_code: number | null;
  has_live_session: boolean;
  is_restored: boolean;
  output_sequence: number;
  generation?: number;
  created_at: string;
  updated_at: string;
};

const projectGroups = [
  {
    id: 'group-1',
    name: 'Macro',
    isOpen: true,
    projects: [
      {
        id: 'project-1',
        name: 'Web',
        mountName: 'web',
        path: 'C:/repos/web',
        created_at: '2026-03-26T08:00:00.000Z',
        status: 'active',
        metadata: {
          description: '',
          tags: [],
          team_members: [],
          api_contracts: [],
          dependencies: [],
        },
      },
      {
        id: 'project-2',
        name: 'API',
        mountName: 'api',
        path: 'C:/repos/api',
        created_at: '2026-03-26T08:00:00.000Z',
        status: 'active',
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

const appStoreState = {
  mode: 'Implement',
  standaloneProjects: [] as Array<(typeof projectGroups)[number]['projects'][number]>,
  projectGroups,
  selectedGroupId: 'group-1' as string | null,
  selectedProjectId: 'project-1' as string | null,
  setSelectedProject: (projectId: string | null) => {
    appStoreState.selectedProjectId = projectId;
  },
};

const chatStoreState = {
  conversations: [
    {
      id: 'conversation-1',
      title: 'manual-feature-1774264545297-kowb7j',
      task_id: 'task-1',
    },
  ],
  selectedConversationId: null as string | null,
};

const eventHandlers: Record<string, ((event: { payload: any }) => void) | undefined> = {};

const buildManualTabDto = (overrides: Partial<TerminalTabDto> = {}): TerminalTabDto => ({
  id: 'manual-tab-project-1',
  kind: 'manual',
  task_id: 'task-1',
  project_id: 'project-1',
  project_name: 'Web',
  mount_name: 'web',
  workspace_path: 'C:/repos/web',
  cwd: 'C:/repos/web',
  title: 'Terminal - Web',
  status: 'idle',
  snapshot: '',
  last_command: null,
  last_exit_code: null,
  has_live_session: true,
  is_restored: false,
  output_sequence: 0,
  created_at: '2026-03-26T09:00:00.000Z',
  updated_at: '2026-03-26T09:05:00.000Z',
  ...overrides,
});

const buildTaskTabDto = (overrides: Partial<TerminalTabDto> = {}): TerminalTabDto => ({
  id: 'task-tab-project-1',
  kind: 'task',
  task_id: 'task-1',
  project_id: 'project-1',
  project_name: 'Web',
  mount_name: 'web',
  workspace_path: 'C:/repos/web/.macro/worktrees/task-1',
  cwd: 'C:/repos/web/.macro/worktrees/task-1',
  title: 'Task 1 Web',
  status: 'restored-disconnected',
  snapshot: 'npm test\r\n',
  last_command: 'npm test',
  last_exit_code: 0,
  has_live_session: false,
  is_restored: true,
  output_sequence: 0,
  created_at: '2026-03-26T09:00:00.000Z',
  updated_at: '2026-03-26T09:05:00.000Z',
  ...overrides,
});

const listenMock = mock(async (eventName: string, handler: (event: { payload: any }) => void) => {
  eventHandlers[eventName] = handler;
  return () => {
    delete eventHandlers[eventName];
  };
});

const terminalListTabsMock = mock(async (): Promise<TerminalTabDto[]> => []);
const terminalCreateRunTabMock = mock(
  async (params: { systemStartId: string; label: string; title: string }): Promise<TerminalTabDto> => buildManualTabDto({
    id: `run-tab-${params.title}`, task_id: `agsdl-run:${params.systemStartId}`, project_id: 'agsdl-run',
    project_name: params.label, mount_name: params.label, workspace_path: '/runs/desk', cwd: '/runs/desk', title: params.title,
  })
);
const terminalReadTabMock = mock(async (tabId: string): Promise<TerminalTabDto> => ({
  ...buildTaskTabDto({ id: tabId }),
}));
const terminalCloseTabMock = mock(async () => undefined);
const terminalCreateSessionMock = mock(
  async (params: {
    projectId?: string | null;
    cwd?: string | null;
  }) => ({
    id: params.projectId ? `session-${params.projectId}` : 'session-general',
    project_id: params.projectId ?? null,
    project_name: params.projectId == null ? null : params.projectId === 'project-2' ? 'API' : 'Web',
    mount_name: params.projectId == null ? null : params.projectId === 'project-2' ? 'api' : 'web',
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
        ? 'C:/repos/api'
        : 'C:/repos/web'),
    status: 'idle',
    last_command: null,
    output: '',
    exit_code: null,
    timed_out: false,
    updated_at: '2026-03-26T10:00:00.000Z',
  })
);
const actualTauriIpc = await import('../services/tauriIpc');
const { loadPreference: actualLoadPreference } = await import('../services/preferences');
const loadPreferenceMock = mock(
  async (key: string): Promise<unknown> =>
    actualLoadPreference(key as any)
);
const savePreferenceMock = mock(async () => undefined);
const registerUseTerminalStoreMocks = async (counter: number) => {
  const actualPreferences = await import(
    `../services/preferences.ts?terminal-store-preferences-test=${counter}`
  );

  mock.module('@tauri-apps/api/event', () => ({
    listen: listenMock,
  }));

  mock.module('../services/tauriIpc', () => ({
    ...actualTauriIpc,
    isTauriAvailable: () => true,
    terminalCreateSession: terminalCreateSessionMock,
    terminalListTabs: terminalListTabsMock,
    terminalCreateRunTab: terminalCreateRunTabMock,
    terminalReadTab: terminalReadTabMock,
    terminalCloseTab: terminalCloseTabMock,
  }));

  mock.module('../services/preferences', () => ({
    ...actualPreferences,
    loadPreference: loadPreferenceMock,
    savePreference: savePreferenceMock,
  }));

  mock.module('./useAppStore', () => ({
    useAppStore: Object.assign(
      <TSelected = typeof appStoreState>(
        selector?: (state: typeof appStoreState) => TSelected
      ) =>
        selector
          ? selector(appStoreState)
          : (appStoreState as unknown as TSelected),
      {
        getState: () => appStoreState,
        setState: (
          patch:
            | Partial<typeof appStoreState>
            | ((state: typeof appStoreState) => Partial<typeof appStoreState>)
        ) => {
          Object.assign(
            appStoreState,
            typeof patch === 'function' ? patch(appStoreState) : patch
          );
        },
        subscribe: () => () => undefined,
      }
    ),
  }));

  mock.module('./useChatStore', () => ({
    useChatStore: Object.assign(
      <TSelected = typeof chatStoreState>(
        selector?: (state: typeof chatStoreState) => TSelected
      ) =>
        selector
          ? selector(chatStoreState)
          : (chatStoreState as unknown as TSelected),
      {
        getState: () => chatStoreState,
        setState: (
          patch:
            | Partial<typeof chatStoreState>
            | ((state: typeof chatStoreState) => Partial<typeof chatStoreState>)
        ) => {
          Object.assign(
            chatStoreState,
            typeof patch === 'function' ? patch(chatStoreState) : patch
          );
        },
        subscribe: () => () => undefined,
      }
    ),
  }));
};

let importCounter = 0;

const loadTerminalStore = async () => {
  importCounter += 1;
  await registerUseTerminalStoreMocks(importCounter);
  return import(`./useTerminalStore.ts?test=${importCounter}`);
};

describe('useTerminalStore', () => {
  afterEach(() => {
    mock.restore();
  });

  beforeEach(() => {
    Object.keys(eventHandlers).forEach((key) => {
      delete eventHandlers[key];
    });
    appStoreState.selectedGroupId = 'group-1';
    appStoreState.selectedProjectId = 'project-1';
    appStoreState.standaloneProjects = [];
    appStoreState.projectGroups = projectGroups;

    terminalListTabsMock.mockReset();
    terminalCreateSessionMock.mockReset();
    terminalReadTabMock.mockReset();
    terminalCloseTabMock.mockReset();
    terminalCloseTabMock.mockImplementation(async () => undefined);
    loadPreferenceMock.mockReset();
    savePreferenceMock.mockReset();
    savePreferenceMock.mockImplementation(async () => undefined);
    listenMock.mockReset();

    listenMock.mockImplementation(async (eventName: string, handler: (event: { payload: any }) => void) => {
      eventHandlers[eventName] = handler;
      return () => {
        delete eventHandlers[eventName];
      };
    });
    terminalListTabsMock.mockImplementation(async () => []);
    terminalCreateSessionMock.mockImplementation(
      async (params: { projectId?: string | null; cwd?: string | null }) => ({
        id: params.projectId ? `session-${params.projectId}` : 'session-general',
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
            ? 'C:/repos/api'
            : 'C:/repos/web'),
        status: 'idle',
        last_command: null,
        output: '',
        exit_code: null,
        timed_out: false,
        updated_at: '2026-03-26T10:00:00.000Z',
      })
    );
    terminalReadTabMock.mockImplementation(async (tabId: string) => ({
      ...buildTaskTabDto({ id: tabId }),
    }));
    loadPreferenceMock.mockImplementation(async (key: string) => {
      if (key === 'terminalActiveTabId') return null;
      if (key === 'terminalLastManualProjectByTask') return {};
      return actualLoadPreference(key as any);
    });
  });

  it('centralizes close for simultaneous callers and ignores a late native tab event', async () => {
    const { createTerminalStore } = await loadTerminalStore();
    const store = createTerminalStore();
    const dto = buildManualTabDto({ id: 'restored-tab' });
    terminalListTabsMock.mockResolvedValueOnce([dto]);
    await store.getState().initialize();
    const tab = store.getState().tabs[dto.id];
    let finishClose!: () => void;
    terminalCloseTabMock.mockImplementationOnce(() => new Promise((resolve) => { finishClose = () => resolve(undefined); }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const close = store.getState().closeTab(tab.id);
    expect(store.getState().closeTab(tab.id)).toBe(close);
    eventHandlers['terminal:closed']?.({ payload: { tab_id: tab.id } });
    finishClose();
    await close;
    eventHandlers['terminal:tab']?.({ payload: { ...dto, generation: 2 } });
    expect(terminalCloseTabMock).toHaveBeenCalledTimes(1);
    expect(store.getState().tabs[tab.id]).toBeUndefined();
    await store.getState().stopRuntime();
  });

  it('drains late listener acquisition and native work before restart without closing native tabs', async () => {
    const { createTerminalStore } = await loadTerminalStore();
    const releases: Array<ReturnType<typeof mock>> = [];
    const registrations: Array<(release: () => void) => void> = [];
    listenMock.mockImplementation(() => new Promise((resolve) => { registrations.push(resolve); }));
    const store = createTerminalStore();
    const starting = store.getState().initialize().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(registrations).toHaveLength(3);
    let drained = false;
    const stopping = store.getState().stopRuntime().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    for (const resolve of registrations) {
      const release = mock(() => undefined);
      releases.push(release);
      resolve(release);
    }
    await Promise.all([starting, stopping]);
    await store.getState().stopRuntime();
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1);
    expect(terminalCloseTabMock).not.toHaveBeenCalled();
    expect(store.getState().initialized).toBe(false);
  });

  it('retries failed subscriptions after cleaning up partial registrations', async () => {
    listenMock.mockImplementationOnce(async () => { throw new Error('offline'); });
    const { useTerminalStore } = await loadTerminalStore();
    await expect(useTerminalStore.getState().initialize()).rejects.toThrow('offline');
    expect(useTerminalStore.getState().initialized).toBe(false);
    expect(Object.keys(eventHandlers)).toHaveLength(0);
    await useTerminalStore.getState().initialize();
    expect(Object.keys(eventHandlers).sort()).toEqual(['terminal:closed', 'terminal:output', 'terminal:tab']);
    expect(listenMock).toHaveBeenCalledTimes(6);
  });

  it('subscribes before listing tabs and replays events over the initial snapshot', async () => {
    const { useTerminalStore } = await loadTerminalStore();
    terminalListTabsMock.mockImplementationOnce(async () => {
      expect(Object.keys(eventHandlers)).toHaveLength(3);
      eventHandlers['terminal:tab']?.({ payload: buildTaskTabDto({ id: 'changed', status: 'completed', generation: 2 }) });
      eventHandlers['terminal:closed']?.({ payload: { tab_id: 'closed' } });
      eventHandlers['terminal:tab']?.({ payload: buildManualTabDto({ id: 'created' }) });
      return [buildTaskTabDto({ id: 'changed', status: 'running', generation: 1 }), buildManualTabDto({ id: 'closed' })];
    });
    await useTerminalStore.getState().initialize();
    expect(useTerminalStore.getState().tabs.changed.status).toBe('completed');
    expect(useTerminalStore.getState().tabs.closed).toBeUndefined();
    expect(useTerminalStore.getState().tabs.created).toBeDefined();
  });

  it('opens numbered run terminals and reveals only those of the open execution', async () => {
    const { useTerminalStore } = await loadTerminalStore();
    const { openWorkflowRun030 } = await import('../services/operateWorkspace');
    openWorkflowRun030({ scope: { systemStartId: 'run-1' } } as Parameters<typeof openWorkflowRun030>[0]);
    try {
      const target = { systemStartId: 'run-1', label: 'Desk' };
      const store = useTerminalStore.getState();
      const [first, same] = await Promise.all([store.openRunTab(target), store.openRunTab(target)]);
      expect(same.id).toBe(first.id);
      const second = await store.openRunTab(target);
      expect([first.title, second.title]).toEqual(['Desk', 'Desk #2']);
      expect(useTerminalStore.getState().activeTabId).toBe(second.id);

      openWorkflowRun030(null);
      const background = await store.openRunTab(target);
      expect(useTerminalStore.getState().activeTabId).not.toBe(background.id);
    } finally {
      openWorkflowRun030(null);
    }
  });

  it('coalesces output by generation before sequence', async () => {
    const { useTerminalStore } = await loadTerminalStore();
    const dto = buildManualTabDto({ id: 'restored-tab' });
    terminalListTabsMock.mockResolvedValueOnce([dto]);
    await useTerminalStore.getState().initialize();
    const tab = useTerminalStore.getState().tabs[dto.id];
    eventHandlers['terminal:output']?.({ payload: { tab_id: tab.id, generation: 20, sequence: 101, snapshot: 'old' } });
    eventHandlers['terminal:tab']?.({ payload: buildManualTabDto({ id: tab.id, generation: 21, snapshot: 'base' }) });
    eventHandlers['terminal:output']?.({ payload: { tab_id: tab.id, generation: 21, sequence: 1, snapshot: 'PROMPT' } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(useTerminalStore.getState().tabs[tab.id].snapshot).toBe('PROMPT');
    expect(useTerminalStore.getState().tabs[tab.id].outputSequence).toBe(1);
  });

  it('keeps a final event that arrives before the terminal creation reply', async () => {
    const { useTerminalStore } = await loadTerminalStore();
    await useTerminalStore.getState().initialize();
    for (const status of ['completed', 'failed']) {
      let finish!: (dto: TerminalTabDto) => void;
      terminalCreateRunTabMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const creating = useTerminalStore.getState().openRunTab({ systemStartId: `run-${status}`, label: 'Desk' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const id = `run-tab-${status}`;
      eventHandlers['terminal:tab']?.({ payload: buildManualTabDto({ id, status, generation: 20, snapshot: 'final', has_live_session: false }) });
      finish(buildManualTabDto({ id, status: 'running', generation: 10, has_live_session: true }));
      expect(await creating).toMatchObject({ status, snapshot: 'final', hasLiveSession: false });
    }
  });

  it('creates general terminal sessions without resolving a project', async () => {
    const { useTerminalStore } = await loadTerminalStore();

    const session = await useTerminalStore.getState().createSession({
      projectId: null,
      cwd: 'C:/Users/test/Documents',
    });

    expect(terminalCreateSessionMock).toHaveBeenCalledWith({
      projectId: null,
      cwd: 'C:/Users/test/Documents',
    });
    expect(session).toMatchObject({
      project_id: null,
      workspace_path: null,
      cwd: 'C:/Users/test/Documents',
    });
    expect(useTerminalStore.getState().lastSessionIdByProjectId).toEqual({});
  });

  it('keeps incomplete native closes inactive and reachable after initialization', async () => {
    const retained = [
      buildManualTabDto({ status: 'closed', has_live_session: false }),
      buildTaskTabDto({
        kind: 'worktree_setup', status: 'closed', has_live_session: false, is_restored: false,
      }),
    ];
    terminalListTabsMock.mockResolvedValueOnce(retained);
    const { useTerminalStore } = await loadTerminalStore();
    await useTerminalStore.getState().initialize();

    expect(useTerminalStore.getState().tabOrder).toEqual(retained.map((tab) => tab.id));
    for (const dto of retained) {
      expect(useTerminalStore.getState().tabs[dto.id].hasLiveSession).toBe(false);
      expect(useTerminalStore.getState().tabs[dto.id].status).toBe('closed');
      await useTerminalStore.getState().closeTab(dto.id);
      expect(terminalCloseTabMock).toHaveBeenCalledWith(dto.id);
      expect(useTerminalStore.getState().tabs[dto.id]).toBeUndefined();
    }
  });

  it('ignores a terminal tab event from an older runtime generation', async () => {
    const { useTerminalStore } = await loadTerminalStore();
    const dto = buildManualTabDto({ id: 'restored-tab' });
    terminalListTabsMock.mockResolvedValueOnce([dto]);
    await useTerminalStore.getState().initialize();
    const tab = useTerminalStore.getState().tabs[dto.id];

    eventHandlers['terminal:tab']?.({
      payload: buildManualTabDto({
        id: tab.id,
        snapshot: 'new snapshot',
        generation: 2,
        output_sequence: 2,
      }),
    });
    eventHandlers['terminal:tab']?.({
      payload: buildManualTabDto({
        id: tab.id,
        snapshot: 'stale snapshot',
        generation: 1,
        output_sequence: 1,
      }),
    });

    expect(useTerminalStore.getState().tabs[tab.id]?.snapshot).toBe('new snapshot');
    expect(useTerminalStore.getState().tabs[tab.id]?.generation).toBe(2);
  });

  it('ignores terminal output from an older runtime generation', async () => {
    const { useTerminalStore } = await loadTerminalStore();
    const dto = buildManualTabDto({ id: 'restored-tab' });
    terminalListTabsMock.mockResolvedValueOnce([dto]);
    await useTerminalStore.getState().initialize();
    const tab = useTerminalStore.getState().tabs[dto.id];

    eventHandlers['terminal:tab']?.({
      payload: buildManualTabDto({
        id: tab.id,
        snapshot: 'current snapshot',
        generation: 2,
        output_sequence: 2,
      }),
    });
    eventHandlers['terminal:output']?.({
      payload: {
        tab_id: tab.id,
        data: 'stale output',
        snapshot: 'stale snapshot',
        sequence: 9,
        generation: 1,
        updated_at: '2026-03-26T10:01:00.000Z',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(useTerminalStore.getState().tabs[tab.id]?.snapshot).toBe('current snapshot');
    expect(useTerminalStore.getState().tabs[tab.id]?.generation).toBe(2);
  });
});
