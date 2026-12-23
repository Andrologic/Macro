import { createLifecycleScope } from '../services/lifecycleScope';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

// Capture once before mock.module rewrites the shared IPC re-export binding.
// A query-suffixed facade still re-exports the same underlying runtime module.
const { isTauriAvailable: actualIsTauriAvailable } = await import('../services/tauriIpc');

type ProjectRecord = {
  id: string;
  name: string;
  path: string;
  isReadOnly?: boolean;
  gitFlowSettings?: { baseBranch: string };
};

type ProjectGroupRecord = {
  id: string;
  name: string;
  isOpen: boolean;
  projects: ProjectRecord[];
};

type ProjectContextRecord = {
  projectId: string;
  groupId: string | null;
  focusProjectId: string | null;
  lastPlanId: string | null;
  lastTaskId: string | null;
  architectConversationId: string | null;
  implementConversationId: string | null;
  updatedAt: string;
};

type RegistryReconcileReportRecord = {
  status: string;
  discoveredProjects: ProjectRecord[];
  addedProjects: ProjectRecord[];
  skippedProjects: Array<{
    projectId?: string | null;
    path: string;
    reason: string;
  }>;
  duplicatePaths: string[];
  invalidPaths: string[];
};

const DEFAULT_UI_PREFS = {
  leftPanelWidth: 280,
  architectLeftPanelWidth: 320,
  rightPanelWidth: 320,
  isLeftPanelOpen: true,
  isRightPanelOpen: true,
  uiZoomMode: 'auto',
  uiZoomLevel: 1,
  codeOverflowMode: 'wrap',
  lastSelectedGroupId: 'group-1',
  lastSelectedProjectId: null,
  lastOpenProjectPath: null,
  lastActiveMode: 'Implement',
  agentType: 'build',
  recentProjects: [],
  macroEnabledProjects: [],
  metadataAutoPush: false,
  metadataMissingUpstreamPolicy: 'ask',
  notificationChannelModes: {},
} as const;

const buildProjectGroup = (
  overrides: Partial<ProjectGroupRecord> = {}
): ProjectGroupRecord => ({
  id: overrides.id ?? 'group-1',
  name: overrides.name ?? 'Macro',
  isOpen: overrides.isOpen ?? true,
  projects:
    overrides.projects ??
    [
      {
        id: 'project-1',
        name: 'Web',
        path: '/repos/web',
        gitFlowSettings: { baseBranch: 'develop' },
      },
      {
        id: 'project-2',
        name: 'API',
        path: '/repos/api',
        gitFlowSettings: { baseBranch: 'develop' },
      },
    ],
});

const buildProjectContext = (
  overrides: Partial<ProjectContextRecord> = {}
): ProjectContextRecord => ({
  projectId: overrides.projectId ?? 'group-1',
  groupId: overrides.groupId ?? 'group-1',
  focusProjectId: overrides.focusProjectId ?? null,
  lastPlanId: overrides.lastPlanId ?? null,
  lastTaskId: overrides.lastTaskId ?? null,
  architectConversationId: overrides.architectConversationId ?? null,
  implementConversationId: overrides.implementConversationId ?? null,
  updatedAt: overrides.updatedAt ?? '2026-04-17T10:00:00.000Z',
});

const chatStoreState = {
  conversations: [] as Array<{
    id: string;
    scope_mode?: string;
    group_id?: string | null;
    project_id?: string | null;
    task_id?: string | null;
    updated_at?: string;
  }>,
  selectedConversationId: null as string | null,
  selectConversation: mock(async (id: string) => {
    chatStoreState.selectedConversationId = id;
    return true;
  }),
  beginArchitectPlanSwitch: mock(() => undefined),
  captureArchitectPlanRecovery: mock((): ((isCurrentActivation: () => boolean) => Promise<void>) => async () => undefined),
  reconcileProjectRegistry: mock(() => undefined),
};

const useChatStoreMock = Object.assign(
  <TSelected = typeof chatStoreState>(
    selector?: (state: typeof chatStoreState) => TSelected
  ) =>
    selector
      ? selector(chatStoreState)
      : (chatStoreState as unknown as TSelected),
  {
    getState: () => chatStoreState,
    subscribe: () => () => undefined,
  }
);

let importCounter = 0;
let preferenceValues: Record<string, unknown> = {};
let projectSwitchPolicy: 'resume_per_project' | 'reset_on_switch' =
  'resume_per_project';
const setProjectSwitchPolicyMock = mock(
  async (_policy?: 'resume_per_project' | 'reset_on_switch') => undefined,
);
let sessionContext: {
  globalProjectId: string | null;
  selectedGroupId: string | null;
  selectedProjectId: string | null;
  mode: string | null;
  updatedAt: string;
} | null = null;
let bootstrapProjectGroups: ProjectGroupRecord[] = [];
let bootstrapStandaloneProjects: ProjectRecord[] = [];
let tauriAvailable = false;

const projectContexts = new Map<string, ProjectContextRecord>();
const getAppBootstrapMock = mock(async () => ({
  standaloneProjects: bootstrapStandaloneProjects,
  projectGroups: bootstrapProjectGroups,
}));
const archiveProjectMock = mock(async (_data: { projectId: string }): Promise<void> => undefined);
const archiveProjectGroupMock = mock(async (_data: { groupId: string }): Promise<void> => undefined);
const createProjectMock = mock(async (data: { name: string; path?: string }) => {
  const project: ProjectRecord = {
    id: `project-${data.name.toLowerCase()}`,
    name: data.name,
    path: data.path ?? `/repos/${data.name.toLowerCase()}`,
    gitFlowSettings: { baseBranch: 'develop' },
  };
  bootstrapStandaloneProjects = [...bootstrapStandaloneProjects, project];
  return { project };
});
const createProjectWithGitSetupMock = mock(async (data: { name: string; path: string }) => {
  const project: ProjectRecord = {
    id: `project-${data.name.toLowerCase()}`,
    name: data.name,
    path: data.path,
    gitFlowSettings: { baseBranch: 'develop' },
  };
  bootstrapStandaloneProjects = [...bootstrapStandaloneProjects, project];
  return { project, detection: {} as never };
});
const createNewProjectRepoMock = mock(async (data: { repoName: string; parentPath: string; folderName: string }) => {
  const project: ProjectRecord = {
    id: `project-${data.repoName.toLowerCase()}`,
    name: data.repoName,
    path: `${data.parentPath}/${data.folderName}`,
    gitFlowSettings: { baseBranch: 'develop' },
  };
  bootstrapStandaloneProjects = [...bootstrapStandaloneProjects, project];
  return { project, detection: {} as never };
});
const cancelProjectOperationMock = mock(async (_requestId: string) => true);
const debugResetProjectMock = mock(async (data: { projectId: string }) => {
  bootstrapProjectGroups = bootstrapProjectGroups
    .map((group) => ({
      ...group,
      projects: group.projects.filter((project) => project.id !== data.projectId),
    }))
    .filter((group) => group.projects.length > 0);
  return {
    projectId: data.projectId,
    projectName: data.projectId,
    removedRegistryEntry: true,
    removedTaskWorktrees: 1,
    removedMetadataWorktree: false,
    removedMacroBranch: false,
    warnings: [],
  };
});
const removeProjectMock = mock(async (data: { projectId: string }) => {
  bootstrapStandaloneProjects = bootstrapStandaloneProjects.filter(
    (project) => project.id !== data.projectId,
  );
  bootstrapProjectGroups = bootstrapProjectGroups
    .map((group) => ({
      ...group,
      projects: group.projects.filter((project) => project.id !== data.projectId),
    }))
    .filter((group) => group.projects.length > 0);
});
const renameProjectMock = mock(async (data: { projectId: string; name: string }) => {
  bootstrapStandaloneProjects = bootstrapStandaloneProjects.map((project) =>
    project.id === data.projectId ? { ...project, name: data.name } : project);
});
const removeProjectGroupMock = mock(async (data: { groupId: string }) => {
  const group = bootstrapProjectGroups.find((candidate) => candidate.id === data.groupId);
  bootstrapStandaloneProjects = [...bootstrapStandaloneProjects, ...(group?.projects ?? [])];
  bootstrapProjectGroups = bootstrapProjectGroups.filter((candidate) => candidate.id !== data.groupId);
});
const workspaceRecoverMissingMetadataMock = mock(async () => ({
  status: 'none',
  restoredCommit: null,
  message: null,
}));
const buildUnchangedRegistryReconcileReport =
  (): RegistryReconcileReportRecord => ({
    status: 'unchanged',
    discoveredProjects: [],
    addedProjects: [],
    skippedProjects: [],
    duplicatePaths: [],
    invalidPaths: [],
  });
const workspaceReconcileProjectRegistryFromHintsMock = mock(
  async (): Promise<RegistryReconcileReportRecord> =>
    buildUnchangedRegistryReconcileReport()
);
const upsertLocalProjectContextStateMock = mock(
  async (input: {
    projectId: string;
    groupId?: string | null;
    focusProjectId?: string | null;
    lastPlanId?: string | null;
    lastTaskId?: string | null;
    architectConversationId?: string | null;
    implementConversationId?: string | null;
  }) => {
    const next = buildProjectContext({
      projectId: input.projectId,
      groupId: input.groupId ?? null,
      focusProjectId: input.focusProjectId ?? null,
      lastPlanId: input.lastPlanId ?? null,
      lastTaskId: input.lastTaskId ?? null,
      architectConversationId: input.architectConversationId ?? null,
      implementConversationId: input.implementConversationId ?? null,
      updatedAt: '2026-04-17T12:00:00.000Z',
    });
    projectContexts.set(input.projectId, next);
    return next;
  }
);
const getLocalProjectContextStateMock = mock(async (projectId: string) =>
  projectContexts.get(projectId) ?? null
);
const reconcileLocalProjectRegistryStateMock = mock(async () => undefined);
const deleteLocalProjectContextStateMock = mock(async (projectId: string) => {
  projectContexts.delete(projectId);
});
const buildSessionContextFromInput = (input: {
  selectedGroupId: string | null;
  selectedProjectId: string | null;
  mode: string;
}): NonNullable<typeof sessionContext> => ({
  globalProjectId: input.selectedGroupId,
  selectedGroupId: input.selectedGroupId,
  selectedProjectId: input.selectedProjectId,
  mode: input.mode,
  updatedAt: '2026-04-17T12:00:00.000Z',
});
const upsertLocalSessionContextStateMock = mock(async (input: {
  selectedGroupId: string | null;
  selectedProjectId: string | null;
  mode: string;
}) => {
  sessionContext = buildSessionContextFromInput(input);
  return sessionContext;
});

const flushAsyncWork = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const registerMockModulePair = (
  basePath: string,
  factory: Parameters<typeof mock.module>[1]
) => {
  mock.module(basePath, factory);
  mock.module(`${basePath}.ts`, factory);
};

const registerUseAppStoreMocks = async () => {
  // These fixtures exercise plan-based Architect, retained by the demo.
  mock.module('../services/operateWorkspace', () => ({ isOperateWorkspace: (mode: string) => mode === 'Implement' }));

  mock.restore();

  const actualPreferences = await import(
    `../services/preferences.ts?use-app-store-preferences-test=${++importCounter}`
  );
  const actualTauriIpc = await import(
    `../services/tauriIpc.ts?use-app-store-tauri-ipc-test=${importCounter}`
  );

  registerMockModulePair('./useChatStore', () => ({
    useChatStore: useChatStoreMock,
  }));
  mock.module('../services', () => ({
    services: {
      getAppBootstrap: getAppBootstrapMock,
      archiveProject: archiveProjectMock,
      archiveProjectGroup: archiveProjectGroupMock,
      createProject: createProjectMock,
      createProjectWithGitSetup: createProjectWithGitSetupMock,
      createNewProjectRepo: createNewProjectRepoMock,
      cancelProjectOperation: cancelProjectOperationMock,
      debugResetProject: debugResetProjectMock,
      removeProject: removeProjectMock,
      renameProject: renameProjectMock,
      removeProjectGroup: removeProjectGroupMock,
    },
  }));
  mock.module('../services/index.ts', () => ({
    services: {
      getAppBootstrap: getAppBootstrapMock,
      archiveProject: archiveProjectMock,
      archiveProjectGroup: archiveProjectGroupMock,
      createProject: createProjectMock,
      createProjectWithGitSetup: createProjectWithGitSetupMock,
      createNewProjectRepo: createNewProjectRepoMock,
      cancelProjectOperation: cancelProjectOperationMock,
      debugResetProject: debugResetProjectMock,
      removeProject: removeProjectMock,
      renameProject: renameProjectMock,
      removeProjectGroup: removeProjectGroupMock,
    },
  }));

  registerMockModulePair('../services/preferences', () => ({
    ...actualPreferences,
    loadPreference: async (key: string) =>
      key in preferenceValues
        ? preferenceValues[key]
        : actualPreferences.PREF_DEFAULTS[key as keyof typeof actualPreferences.PREF_DEFAULTS],
    savePreference: async (key: string, value: unknown) => {
      preferenceValues[key] = value;
    },
    savePreferenceDebounced: () => undefined,
    purgeLegacyImplementExecutionModePreference: async () => undefined,
  }));

  registerMockModulePair('../services/localProjectContext', () => ({
    getLocalProjectContextState: getLocalProjectContextStateMock,
    getLocalSessionContextState: async () => sessionContext,
    getProjectSwitchPolicy: async () => projectSwitchPolicy,
    reconcileLocalProjectRegistryState: reconcileLocalProjectRegistryStateMock,
    deleteLocalProjectContextState: deleteLocalProjectContextStateMock,
    setProjectSwitchPolicy: setProjectSwitchPolicyMock,
    upsertLocalProjectContextState: upsertLocalProjectContextStateMock,
    upsertLocalSessionContextState: upsertLocalSessionContextStateMock,
  }));

  registerMockModulePair('../services/tauriIpc', () => ({
    ...actualTauriIpc,
    isTauriAvailable: () => tauriAvailable || actualIsTauriAvailable(),
    workspaceArchitectInvalidate: async () => undefined,
    workspaceRecoverMissingMetadata: workspaceRecoverMissingMetadataMock,
    workspaceReconcileProjectRegistryFromHints:
      workspaceReconcileProjectRegistryFromHintsMock,
  }));

  registerMockModulePair('../utils/devLogger', () => ({
    devLogger: {
      info: () => undefined,
      log: () => undefined,
      warn: () => undefined,
    },
  }));
};

const loadIsolatedUseAppStore = async () => {
  importCounter += 1;
  const module = await import(`./useAppStore.ts?projects-test=${importCounter}`);
  return module;
};

describe('useAppStore projects and navigation', () => {
  beforeEach(async () => {
    preferenceValues = { ...DEFAULT_UI_PREFS };
    projectSwitchPolicy = 'resume_per_project';
    sessionContext = null;
    bootstrapStandaloneProjects = [];
    bootstrapProjectGroups = [buildProjectGroup()];
    tauriAvailable = false;
    projectContexts.clear();
    setProjectSwitchPolicyMock.mockClear();
    getAppBootstrapMock.mockClear();
    createProjectMock.mockClear();
    createProjectMock.mockImplementation(async (data: { name: string; path?: string }) => {
      const project: ProjectRecord = {
        id: `project-${data.name.toLowerCase()}`,
        name: data.name,
        path: data.path ?? `/repos/${data.name.toLowerCase()}`,
        gitFlowSettings: { baseBranch: 'develop' },
      };
      bootstrapStandaloneProjects = [...bootstrapStandaloneProjects, project];
      return { project };
    });
    createProjectWithGitSetupMock.mockClear();
    createNewProjectRepoMock.mockClear();
    cancelProjectOperationMock.mockClear();
    getAppBootstrapMock.mockImplementation(async () => ({
      standaloneProjects: bootstrapStandaloneProjects,
      projectGroups: bootstrapProjectGroups,
    }));
    debugResetProjectMock.mockClear();
    removeProjectMock.mockClear();
    renameProjectMock.mockClear();
    removeProjectGroupMock.mockClear();
    debugResetProjectMock.mockImplementation(async (data: { projectId: string }) => {
      bootstrapProjectGroups = bootstrapProjectGroups
        .map((group) => ({
          ...group,
          projects: group.projects.filter((project) => project.id !== data.projectId),
        }))
        .filter((group) => group.projects.length > 0);
      return {
        projectId: data.projectId,
        projectName: data.projectId,
        removedRegistryEntry: true,
        removedTaskWorktrees: 1,
        removedMetadataWorktree: false,
        removedMacroBranch: false,
        warnings: [],
      };
    });
    workspaceRecoverMissingMetadataMock.mockClear();
    workspaceRecoverMissingMetadataMock.mockImplementation(async () => ({
      status: 'none',
      restoredCommit: null,
      message: null,
    }));
    workspaceReconcileProjectRegistryFromHintsMock.mockClear();
    workspaceReconcileProjectRegistryFromHintsMock.mockImplementation(
      async (): Promise<RegistryReconcileReportRecord> =>
        buildUnchangedRegistryReconcileReport()
    );
    upsertLocalProjectContextStateMock.mockClear();
    reconcileLocalProjectRegistryStateMock.mockClear();
    reconcileLocalProjectRegistryStateMock.mockImplementation(async () => undefined);
    deleteLocalProjectContextStateMock.mockClear();
    upsertLocalSessionContextStateMock.mockClear();
    chatStoreState.beginArchitectPlanSwitch.mockClear();
    chatStoreState.selectConversation.mockClear();
    chatStoreState.reconcileProjectRegistry.mockClear();
    chatStoreState.conversations = [];
    chatStoreState.selectedConversationId = null;
    await registerUseAppStoreMocks();
  });

  afterEach(() => {
    mock.restore();
  });

  it('persists the requested project context storage policy', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();

    await useAppStore.getState().setProjectSwitchPolicy('reset_on_switch');

    expect(useAppStore.getState().projectSwitchPolicy).toBe('reset_on_switch');
    expect(setProjectSwitchPolicyMock).toHaveBeenCalledWith('reset_on_switch');
  });

  for (const kind of ['project', 'group'] as const) {
    for (const navigate of [false, true]) {
      it(`preserves current selection during deferred ${kind} archive, navigation=${navigate}`, async () => {
        const { useAppStore } = await loadIsolatedUseAppStore();
        const group = buildProjectGroup();
        const projectId = group.projects[0].id;
        const other = { id: 'other', name: 'Other', path: '/repos/other' };
        bootstrapProjectGroups = [group];
        bootstrapStandaloneProjects = [other];
        useAppStore.setState({
          projectGroups: [group] as never,
          standaloneProjects: [other] as never,
          selectedGroupId: kind === 'group' ? group.id : null,
          selectedProjectId: kind === 'project' ? projectId : null,
        });
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => { finish = resolve; });
        if (kind === 'project') archiveProjectMock.mockImplementationOnce(() => pending);
        else archiveProjectGroupMock.mockImplementationOnce(() => pending);
        const operation = kind === 'project'
          ? useAppStore.getState().archiveProject(projectId)
          : useAppStore.getState().archiveProjectGroup(group.id);
        if (navigate) useAppStore.setState({ selectedGroupId: null, selectedProjectId: other.id });
        finish();
        await operation;
        expect(useAppStore.getState().selectedProjectId).toBe(navigate ? other.id : null);
        expect(useAppStore.getState().selectedGroupId).toBeNull();
      });
    }
  }

  it('stops bootstrap after its pending read without replacing the visible selection', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const scope = createLifecycleScope();
    let release!: () => void;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    getAppBootstrapMock.mockImplementationOnce(async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      return { plan: null, standaloneProjects: [], projectGroups: [], planNodes: [], predictedBranches: [] };
    });
    useAppStore.setState({ mode: 'Chat', selectedProjectId: 'visible-project' });
    const initializing = useAppStore.getState().initializeCritical(scope).catch((error: unknown) => error);
    await reading;
    scope.stop();
    release();
    expect((await initializing).name).toBe('LifecycleStoppedError');
    expect(useAppStore.getState().selectedProjectId).toBe('visible-project');
    expect(useAppStore.getState().mode).toBe('Chat');
  });

  it('does not reconcile or restore after an admitted session write finishes after stop', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const scope = createLifecycleScope();
    let release!: () => void;
    upsertLocalSessionContextStateMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return null as never;
    });
    const resuming = useAppStore.getState().resumeAfterInitialize(scope).catch((error: unknown) => error);
    scope.stop();
    release();
    expect((await resuming).name).toBe('LifecycleStoppedError');
    expect(reconcileLocalProjectRegistryStateMock).not.toHaveBeenCalled();
    expect(getLocalProjectContextStateMock).not.toHaveBeenCalled();
  });

  it.each(['Implement', 'Chat', 'Architect'] as const)(
    'restores project focus in %s and leaves the remembered plan, task and conversations of the past untouched',
    async (mode) => {
      preferenceValues.lastActiveMode = mode;
      sessionContext = {
        globalProjectId: 'group-1', selectedGroupId: 'group-1', selectedProjectId: 'project-1',
        mode, updatedAt: '2026-10-01T00:00:00.000Z',
      };
      const remembered = {
        lastPlanId: 'old-plan', lastTaskId: 'old-task',
        architectConversationId: 'old-plan-conversation', implementConversationId: 'old-task-conversation',
      };
      projectContexts.set('group-1', buildProjectContext({
        projectId: 'group-1', groupId: 'group-1', focusProjectId: 'project-1', ...remembered,
      }));
      const { useAppStore } = await loadIsolatedUseAppStore();
      await useAppStore.getState().initializeCritical();
      await useAppStore.getState().resumeAfterInitialize();

      expect(useAppStore.getState()).toMatchObject({ mode, selectedProjectId: 'project-1' });
      useAppStore.getState().setSelectedGroup(null);
      await flushAsyncWork();
      expect(projectContexts.get('group-1')).toMatchObject(remembered);
    },
  );

  it('keeps the current project and mode when a rename finishes after navigation', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const projects = ['a', 'b'].map((id) => ({ id, name: id, path: `/synthetic/${id}` }));
    bootstrapStandaloneProjects = projects;
    bootstrapProjectGroups = [];
    useAppStore.setState({ standaloneProjects: projects as never, projectGroups: [], selectedGroupId: null, selectedProjectId: 'a', mode: 'Implement' });
    let release!: () => void;
    getAppBootstrapMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { plan: null, standaloneProjects: projects, projectGroups: [], planNodes: [], predictedBranches: [] };
    });
    const pending = useAppStore.getState().renameProject('a', 'Renamed');
    useAppStore.setState({ selectedProjectId: 'b', mode: 'Chat' });
    release();
    await pending;
    expect(useAppStore.getState().getProjectById('a')?.name).toBe('Renamed');
    expect(useAppStore.getState().selectedProjectId).toBe('b');
    expect(sessionContext?.selectedProjectId).toBe('b');
    expect(sessionContext?.mode).toBe('Chat');
  });

  it('discards a registry read overtaken by a project removal', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const projects = ['a', 'b'].map((id) => ({ id, name: id, path: `/synthetic/${id}` }));
    bootstrapStandaloneProjects = projects;
    bootstrapProjectGroups = [];
    useAppStore.setState({ standaloneProjects: projects as never, projectGroups: [], selectedGroupId: null, selectedProjectId: 'b' });
    let release!: () => void;
    getAppBootstrapMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { plan: null, standaloneProjects: projects, projectGroups: [], planNodes: [], predictedBranches: [] };
    });
    const pending = useAppStore.getState().refreshProjectRegistry();
    await useAppStore.getState().removeProject('a');
    const reconcileCount = reconcileLocalProjectRegistryStateMock.mock.calls.length;
    release();
    await pending;
    expect(useAppStore.getState().standaloneProjects.map((project: ProjectRecord) => project.id)).toEqual(['b']);
    expect(reconcileLocalProjectRegistryStateMock.mock.calls.length).toBe(reconcileCount);
  });

  it('invalidates a pending registry read as soon as a durable mutation starts', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const project = { id: 'a', name: 'A', path: '/synthetic/a' };
    bootstrapStandaloneProjects = [project];
    bootstrapProjectGroups = [];
    useAppStore.setState({ standaloneProjects: [project] as never, projectGroups: [], selectedGroupId: null, selectedProjectId: 'a' });
    let releaseRead!: () => void;
    let releaseMutation!: () => void;
    let mutationStarted!: () => void;
    const started = new Promise<void>((resolve) => { mutationStarted = resolve; });
    getAppBootstrapMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { releaseRead = resolve; });
      return { plan: null, standaloneProjects: [project], projectGroups: [], planNodes: [], predictedBranches: [] };
    });
    renameProjectMock.mockImplementationOnce(async () => {
      mutationStarted();
      await new Promise<void>((resolve) => { releaseMutation = resolve; });
      bootstrapStandaloneProjects = [{ ...project, name: 'Renamed' }];
    });
    const refresh = useAppStore.getState().refreshProjectRegistry();
    const rename = useAppStore.getState().renameProject('a', 'Renamed');
    await started;
    const count = reconcileLocalProjectRegistryStateMock.mock.calls.length;
    releaseRead();
    await refresh;
    expect(reconcileLocalProjectRegistryStateMock.mock.calls.length).toBe(count);
    releaseMutation();
    await rename;
    expect(useAppStore.getState().getProjectById('a')?.name).toBe('Renamed');
  });

  it('preserves remembered projects and timestamps after dissolving their group', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const group = buildProjectGroup();
    const remembered = group.projects.map((project) => ({ projectId: project.id, groupId: group.id, name: project.name, path: project.path, lastOpenedAt: '2026-01-01T00:00:00Z' }));
    useAppStore.setState({ standaloneProjects: [], projectGroups: [group] as never, selectedGroupId: group.id, recentProjects: remembered, macroEnabledProjects: remembered });
    await useAppStore.getState().removeProjectGroup(group.id);
    expect(useAppStore.getState().recentProjects).toEqual(remembered.map((entry) => ({ ...entry, groupId: null })));
    expect(useAppStore.getState().macroEnabledProjects).toEqual(useAppStore.getState().recentProjects);
    await useAppStore.getState().removeProject(group.projects[0].id);
    expect(useAppStore.getState().recentProjects.map((entry: { projectId: string }) => entry.projectId)).toEqual([group.projects[1].id]);
  });

  it('does not mutate a replacement project with the same name', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const old = { id: 'old', name: 'App', path: '/synthetic/old' };
    bootstrapStandaloneProjects = [{ id: 'replacement', name: 'App', path: '/synthetic/new' }];
    bootstrapProjectGroups = [];
    useAppStore.setState({ standaloneProjects: [old] as never, projectGroups: [], selectedGroupId: null, selectedProjectId: old.id });
    await useAppStore.getState().removeProject(old.id);
    expect(removeProjectMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().standaloneProjects.map((project: ProjectRecord) => project.id)).toEqual(['replacement']);
  });

  it('propagates a rejected rename without publishing a changed catalog', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const project = { id: 'a', name: 'Original', path: '/synthetic/a' };
    bootstrapStandaloneProjects = [project];
    bootstrapProjectGroups = [];
    useAppStore.setState({ standaloneProjects: [project] as never, projectGroups: [], selectedGroupId: null, selectedProjectId: project.id });
    renameProjectMock.mockImplementationOnce(async () => { throw new Error('Synthetic persistence failure'); });
    await expect(useAppStore.getState().renameProject(project.id, 'Changed')).rejects.toMatchObject({ message: 'Synthetic persistence failure' });
    expect(useAppStore.getState().getProjectById(project.id)?.name).toBe('Original');
    expect(useAppStore.getState().isLoading).toBe(false);
    expect(useAppStore.getState().lastError).toBe('Synthetic persistence failure');
  });

  it('reports an outgoing context persistence failure and stops restoration', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    useAppStore.setState({ projectGroups: bootstrapProjectGroups as never, selectedGroupId: 'group-1' });
    upsertLocalProjectContextStateMock.mockImplementationOnce(async () => { throw new Error('Synthetic context failure'); });
    getLocalProjectContextStateMock.mockClear();
    useAppStore.getState().setSelectedGroup(null);
    await flushAsyncWork();
    expect(useAppStore.getState().lastError).toBe('Synthetic context failure');
    expect(getLocalProjectContextStateMock.mock.calls).toEqual([['group-1']]);
  });

  it('ignores an old group restoration after selecting another group', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const second = buildProjectGroup({ id: 'second', projects: [{ id: 'c', name: 'C', path: '/synthetic/c' }, { id: 'd', name: 'D', path: '/synthetic/d' }] });
    useAppStore.setState({ projectGroups: [...bootstrapProjectGroups, second] as never, selectedGroupId: null, selectedProjectId: null, projectSwitchPolicy: 'resume_per_project' });
    let release!: () => void;
    getLocalProjectContextStateMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return buildProjectContext({ projectId: 'group-1', groupId: 'group-1', focusProjectId: 'project-1' });
    });
    useAppStore.getState().setSelectedGroup('group-1', {});
    await flushAsyncWork();
    useAppStore.getState().setSelectedGroup(second.id, {});
    await flushAsyncWork();
    release();
    await flushAsyncWork();
    expect(useAppStore.getState().selectedGroupId).toBe(second.id);
    expect(useAppStore.getState().selectedProjectId).toBeNull();
    expect(sessionContext?.selectedGroupId).toBe(second.id);
  });

  it('preserves navigation while the registry snapshot is pending', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    const projects = ['a', 'b'].map((id) => ({ id, name: id, path: `/repos/${id}` }));
    useAppStore.setState({ standaloneProjects: projects as never, projectGroups: [], selectedProjectId: 'a', selectedGroupId: null });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    getAppBootstrapMock.mockImplementationOnce(async () => {
      await pending;
      return { plan: null, standaloneProjects: projects, projectGroups: [], planNodes: [], predictedBranches: [] };
    });
    const operation = useAppStore.getState().refreshProjectRegistry();
    useAppStore.setState({ selectedProjectId: 'b' });
    finish();
    await operation;
    expect(useAppStore.getState().selectedProjectId).toBe('b');
    expect(upsertLocalSessionContextStateMock).toHaveBeenLastCalledWith(expect.objectContaining({ selectedProjectId: 'b' }));
    expect(reconcileLocalProjectRegistryStateMock).toHaveBeenLastCalledWith(expect.objectContaining({ selectedProjectId: 'b' }));
  });

  for (const phase of ['persist', 'reconcile'] as const) {
    it(`repairs stale session writes when navigation happens during refresh ${phase}`, async () => {
      const { useAppStore } = await loadIsolatedUseAppStore();
      const projects = ['a', 'b'].map((id) => ({ id, name: id, path: `/repos/${id}` }));
      bootstrapStandaloneProjects = projects;
      bootstrapProjectGroups = [];
      useAppStore.setState({ standaloneProjects: projects as never, projectGroups: [], selectedProjectId: 'a', selectedGroupId: null });
      let finish!: () => void;
      let started!: () => void;
      const pending = new Promise<void>((resolve) => { finish = resolve; });
      const entered = new Promise<void>((resolve) => { started = resolve; });
      if (phase === 'persist') {
        upsertLocalSessionContextStateMock.mockImplementationOnce(async (input) => {
          started();
          await pending;
          sessionContext = buildSessionContextFromInput(input);
          return sessionContext;
        });
      } else {
        reconcileLocalProjectRegistryStateMock.mockImplementationOnce(async () => {
          started();
          await pending;
        });
      }
      const operation = useAppStore.getState().refreshProjectRegistry();
      await entered;
      useAppStore.setState({ selectedProjectId: 'b' });
      finish();
      await operation;
      expect(useAppStore.getState().selectedProjectId).toBe('b');
      expect(upsertLocalSessionContextStateMock).toHaveBeenLastCalledWith(expect.objectContaining({ selectedProjectId: 'b' }));
      expect(reconcileLocalProjectRegistryStateMock).toHaveBeenLastCalledWith(expect.objectContaining({ selectedProjectId: 'b' }));
    });
  }

  it('serializes post-create session persistence for both creation variants', async () => {
    bootstrapProjectGroups = [];
    bootstrapStandaloneProjects = [];
    const { useAppStore } = await loadIsolatedUseAppStore();
    const variants = [
      {
        label: 'plain',
        create: (round: number) => useAppStore.getState().createProject({
          name: `LatestPlain${round}`,
          description: '',
          groupId: null,
          path: `/repos/latest-plain-${round}`,
          requestId: `latest-plain-${round}`,
        }),
      },
      {
        label: 'new-repo',
        create: (round: number) => useAppStore.getState().createNewProjectRepo({
          repoName: `LatestRepo${round}`,
          parentPath: '/repos',
          folderName: `latest-repo-${round}`,
          groupId: null,
          requestId: `latest-repo-${round}`,
        }),
      },
    ];

    for (const [round, variant] of variants.entries()) {
      let releaseOlderPersistence!: () => void;
      let signalOlderStarted!: () => void;
      let signalLatestPersisted!: () => void;
      const olderStarted = new Promise<void>((resolve) => {
        signalOlderStarted = resolve;
      });
      const olderPersistence = new Promise<void>((resolve) => {
        releaseOlderPersistence = resolve;
      });
      const latestPersisted = new Promise<void>((resolve) => {
        signalLatestPersisted = resolve;
      });
      upsertLocalSessionContextStateMock
        .mockImplementationOnce(async (input) => {
          signalOlderStarted();
          await olderPersistence;
          sessionContext = buildSessionContextFromInput(input);
          return sessionContext;
        })
        .mockImplementationOnce(async (input) => {
          sessionContext = buildSessionContextFromInput(input);
          signalLatestPersisted();
          return sessionContext;
        });

      await useAppStore.getState().createProject({
        name: `Older${round}`,
        description: '',
        groupId: null,
        path: `/repos/older-${round}`,
        requestId: `older-${round}`,
      });
      await olderStarted;
      const latest = await variant.create(round);
      const latestProject = 'project' in latest ? latest.project : latest;

      releaseOlderPersistence();
      await latestPersisted;

      expect(sessionContext?.selectedProjectId, variant.label).toBe(latestProject.id);
      expect(useAppStore.getState().selectedProjectId, variant.label).toBe(latestProject.id);
    }
  });

  it('selects a recovered standalone project on initialize when no remembered selection is valid', async () => {
    bootstrapProjectGroups = [];
    bootstrapStandaloneProjects = [
      {
        id: 'project-sample-app-1780329499166',
        name: 'sample_sales',
        path: '/Users/example/projects/sample_sales',
        gitFlowSettings: { baseBranch: 'main' },
      },
    ];
    preferenceValues.lastSelectedGroupId = 'missing-group';
    preferenceValues.lastSelectedProjectId = null;
    preferenceValues.lastOpenProjectPath = null;
    preferenceValues.recentProjects = [];

    const { useAppStore } = await loadIsolatedUseAppStore();
    await useAppStore.getState().initializeCritical();

    expect(useAppStore.getState().selectedGroupId).toBeNull();
    expect(useAppStore.getState().selectedProjectId).toBe(
      'project-sample-app-1780329499166',
    );
    expect(useAppStore.getState().standaloneProjects).toHaveLength(1);
  });

  it('does not recover metadata automatically when the initial bootstrap fails', async () => {
    tauriAvailable = true;
    getAppBootstrapMock.mockImplementationOnce(async () => {
      throw new Error('metadata missing');
    });

    const { useAppStore } = await loadIsolatedUseAppStore();
    await useAppStore.getState().initializeCritical();

    expect(workspaceRecoverMissingMetadataMock).not.toHaveBeenCalled();
    expect(workspaceReconcileProjectRegistryFromHintsMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().projectGroups).toHaveLength(0);
    expect(useAppStore.getState().standaloneProjects).toHaveLength(0);
    expect(useAppStore.getState().lastError).toContain(
      'Macro opened an empty shell',
    );
  });

  it('does not restore a remembered standalone project missing from workspace metadata during startup', async () => {
    tauriAvailable = true;
    bootstrapProjectGroups = [];
    bootstrapStandaloneProjects = [];
    const currentProject: ProjectRecord = {
      id: 'project-sample-sales-1780653766405',
      name: 'sample_sales',
      path: '/repos/sample_sales',
      gitFlowSettings: { baseBranch: 'main' },
    };
    preferenceValues.lastActiveMode = 'Architect';
    preferenceValues.lastSelectedGroupId = null;
    preferenceValues.lastSelectedProjectId = currentProject.id;
    preferenceValues.lastOpenProjectPath = currentProject.path;
    preferenceValues.macroEnabledProjects = [
      {
        projectId: currentProject.id,
        groupId: null,
        name: currentProject.name,
        path: currentProject.path,
        lastOpenedAt: '2026-05-22T08:00:00.000Z',
      },
    ];
    workspaceReconcileProjectRegistryFromHintsMock.mockImplementation(
      async (): Promise<RegistryReconcileReportRecord> => {
        bootstrapStandaloneProjects = [currentProject];
        return {
          status: 'reconciled',
          discoveredProjects: [],
          addedProjects: [currentProject],
          skippedProjects: [],
          duplicatePaths: [],
          invalidPaths: [],
        };
      },
    );

    const { useAppStore } = await loadIsolatedUseAppStore();
    await useAppStore.getState().initialize();

    expect(workspaceRecoverMissingMetadataMock).not.toHaveBeenCalled();
    expect(workspaceReconcileProjectRegistryFromHintsMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().standaloneProjects).toHaveLength(0);
    expect(useAppStore.getState().selectedGroupId).toBeNull();
    expect(useAppStore.getState().selectedProjectId).toBeNull();
    expect(useAppStore.getState().macroEnabledProjects).toEqual([
      expect.objectContaining({
        projectId: currentProject.id,
        name: currentProject.name,
        path: currentProject.path,
      }),
    ]);
  });

  it('keeps remembered project hints without reconciling them automatically', async () => {
    tauriAvailable = true;
    bootstrapProjectGroups = [];
    bootstrapStandaloneProjects = [];
    const rememberedProject: ProjectRecord = {
      id: 'project-sample-sales-1780653766405',
      name: 'sample_sales',
      path: '/repos/sample_sales',
      gitFlowSettings: { baseBranch: 'main' },
    };
    preferenceValues.lastSelectedGroupId = null;
    preferenceValues.lastSelectedProjectId = rememberedProject.id;
    preferenceValues.lastOpenProjectPath = rememberedProject.path;
    preferenceValues.macroEnabledProjects = [
      {
        projectId: rememberedProject.id,
        groupId: null,
        name: rememberedProject.name,
        path: rememberedProject.path,
        lastOpenedAt: '2026-06-05T08:00:00.000Z',
      },
    ];
    const { useAppStore } = await loadIsolatedUseAppStore();
    await useAppStore.getState().initialize();

    expect(workspaceReconcileProjectRegistryFromHintsMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().standaloneProjects).toEqual([]);
    expect(useAppStore.getState().selectedProjectId).toBeNull();
    expect(useAppStore.getState().macroEnabledProjects).toEqual([
      expect.objectContaining({
        projectId: rememberedProject.id,
        name: rememberedProject.name,
        path: rememberedProject.path,
      }),
    ]);
    expect(useAppStore.getState().recentProjects).toEqual([]);
  });

  it('does not restore discovered sibling @macro projects automatically', async () => {
    tauriAvailable = true;
    const knownGroup = buildProjectGroup({
      id: 'group-sysml',
      name: 'sysml',
      projects: [
        {
          id: 'project-sysml',
          name: 'sysml-drone-demo',
          path: '/repos/sysml-drone-demo',
          gitFlowSettings: { baseBranch: 'main' },
        },
      ],
    });
    bootstrapProjectGroups = [knownGroup];
    bootstrapStandaloneProjects = [];
    preferenceValues.recentProjects = [];
    preferenceValues.macroEnabledProjects = [];
    preferenceValues.lastOpenProjectPath = null;
    const { useAppStore } = await loadIsolatedUseAppStore();
    await useAppStore.getState().initialize();

    expect(workspaceReconcileProjectRegistryFromHintsMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().standaloneProjects).toEqual([
      expect.objectContaining({
        id: 'project-sysml',
        name: 'sysml-drone-demo',
        path: '/repos/sysml-drone-demo',
      }),
    ]);
    expect(useAppStore.getState().projectGroups).toEqual([]);
  });

  it('opens an empty degraded shell when bootstrap and local recovery fail', async () => {
    tauriAvailable = true;
    getAppBootstrapMock.mockImplementation(async () => {
      throw new Error('metadata corrupt');
    });

    const { useAppStore } = await loadIsolatedUseAppStore();
    await useAppStore.getState().initializeCritical();

    expect(workspaceRecoverMissingMetadataMock).not.toHaveBeenCalled();
    expect(workspaceReconcileProjectRegistryFromHintsMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().projectGroups).toEqual([]);
    expect(useAppStore.getState().lastError).toContain(
      'Macro opened an empty shell',
    );
  });

  it('debug-resets the selected project without surfacing a registry repair banner', async () => {
    projectContexts.set('project-1', buildProjectContext({ projectId: 'project-1' }));

    const { useAppStore } = await loadIsolatedUseAppStore();
    useAppStore.setState({
      mode: 'Implement',
      projectGroups: bootstrapProjectGroups,
      selectedGroupId: 'group-1',
      selectedProjectId: 'project-1',
      projectRegistryRepairSummary: null,
    });

    await useAppStore.getState().debugResetProject('project-1');

    expect(useAppStore.getState().selectedGroupId).toBeNull();
    expect(useAppStore.getState().selectedProjectId).toBe('project-2');
    expect(useAppStore.getState().projectRegistryRepairSummary).toBeNull();
    expect(projectContexts.has('project-1')).toBe(false);
    expect(deleteLocalProjectContextStateMock.mock.calls).toHaveLength(1);
    expect(sessionContext?.selectedProjectId).toBe('project-2');
  });

  it('debug-resets a non-selected project while preserving the current valid focus', async () => {
    const { useAppStore } = await loadIsolatedUseAppStore();
    useAppStore.setState({
      mode: 'Implement',
      projectGroups: bootstrapProjectGroups,
      selectedGroupId: 'group-1',
      selectedProjectId: 'project-2',
      projectRegistryRepairSummary: null,
    });

    await useAppStore.getState().debugResetProject('project-1');

    expect(useAppStore.getState().selectedGroupId).toBeNull();
    expect(useAppStore.getState().selectedProjectId).toBe('project-2');
    expect(useAppStore.getState().projectRegistryRepairSummary).toBeNull();
    expect(sessionContext?.selectedProjectId).toBe('project-2');
  });

  it('debug-resets the last project into an empty clean selection', async () => {
    bootstrapProjectGroups = [
      buildProjectGroup({
        projects: [
          {
            id: 'project-only',
            name: 'Only',
            path: '/repos/only',
            gitFlowSettings: { baseBranch: 'develop' },
          },
        ],
      }),
    ];

    const { useAppStore } = await loadIsolatedUseAppStore();
    useAppStore.setState({
      mode: 'Implement',
      projectGroups: bootstrapProjectGroups,
      selectedGroupId: 'group-1',
      selectedProjectId: 'project-only',
      projectRegistryRepairSummary: null,
    });

    await useAppStore.getState().debugResetProject('project-only');

    expect(useAppStore.getState().projectGroups).toEqual([]);
    expect(useAppStore.getState().selectedGroupId).toBeNull();
    expect(useAppStore.getState().selectedProjectId).toBeNull();
    expect(useAppStore.getState().projectRegistryRepairSummary).toBeNull();
    expect(sessionContext?.selectedProjectId).toBeNull();
  });

  it('removes the last project and clears selection, remembered lists, preferences, and session', async () => {
    const onlyProject = {
      id: 'project-only',
      name: 'Only',
      path: '/repos/only',
      gitFlowSettings: { baseBranch: 'develop' },
    };
    bootstrapProjectGroups = [buildProjectGroup({ projects: [onlyProject] })];
    const rememberedProject = {
      projectId: onlyProject.id,
      groupId: 'group-1',
      name: onlyProject.name,
      path: onlyProject.path,
      lastOpenedAt: '2026-08-15T10:00:00.000Z',
    };
    preferenceValues.lastSelectedGroupId = 'group-1';
    preferenceValues.lastSelectedProjectId = onlyProject.id;
    preferenceValues.lastOpenProjectPath = onlyProject.path;
    preferenceValues.recentProjects = [rememberedProject];
    preferenceValues.macroEnabledProjects = [rememberedProject];
    projectContexts.set(
      onlyProject.id,
      buildProjectContext({ projectId: onlyProject.id }),
    );

    const { useAppStore } = await loadIsolatedUseAppStore();
    useAppStore.setState({
      mode: 'Implement',
      projectGroups: bootstrapProjectGroups,
      standaloneProjects: [],
      selectedGroupId: 'group-1',
      selectedProjectId: onlyProject.id,
      recentProjects: [rememberedProject],
      macroEnabledProjects: [rememberedProject],
    });

    await useAppStore.getState().removeProject(onlyProject.id);
    await flushAsyncWork();

    const state = useAppStore.getState();
    expect(state.projectGroups).toEqual([]);
    expect(state.standaloneProjects).toEqual([]);
    expect(state.selectedGroupId).toBeNull();
    expect(state.selectedProjectId).toBeNull();
    expect(state.recentProjects).toEqual([]);
    expect(state.macroEnabledProjects).toEqual([]);
    expect(preferenceValues.lastSelectedGroupId).toBeNull();
    expect(preferenceValues.lastSelectedProjectId).toBeNull();
    expect(preferenceValues.lastOpenProjectPath).toBeNull();
    expect(preferenceValues.recentProjects).toEqual([]);
    expect(preferenceValues.macroEnabledProjects).toEqual([]);
    expect(sessionContext?.selectedGroupId).toBeNull();
    expect(sessionContext?.selectedProjectId).toBeNull();
    expect(projectContexts.has(onlyProject.id)).toBe(false);
  });

  it('preserves the latest mode while group notification navigation settles', async () => {
    const secondGroup = buildProjectGroup({
      id: 'group-2',
      name: 'Companion',
      projects: [
        {
          id: 'project-3',
          name: 'Desktop',
          path: '/repos/desktop',
          gitFlowSettings: { baseBranch: 'develop' },
        },
      ],
    });
    const { useAppStore } = await loadIsolatedUseAppStore();
    getLocalProjectContextStateMock.mockClear();
    useAppStore.setState({
      mode: 'Chat',
      projectGroups: [...bootstrapProjectGroups, secondGroup],
      selectedGroupId: 'group-1',
      selectedProjectId: null,
    });

    useAppStore.getState().setSelectedGroup('group-2', {
      restoreProjectContext: false,
    });
    useAppStore.getState().setMode('Architect');
    await flushAsyncWork();

    expect(useAppStore.getState().selectedGroupId).toBe('group-2');
    expect(useAppStore.getState().mode).toBe('Architect');
    expect(sessionContext?.selectedGroupId).toBe('group-2');
    expect(sessionContext?.mode).toBe('Architect');
    expect(getLocalProjectContextStateMock.mock.calls).toEqual([['group-1']]);
  });
});
