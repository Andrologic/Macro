import { beforeEach, describe, expect, it, mock } from 'bun:test';

let importCounter = 0;

const loadProjectExecutionContext = async () => {
  mock.restore();
  importCounter += 1;
  return import(`./projectExecutionContext.ts?project-execution-context=${importCounter}`);
};

describe('resolveProjectExecutionContext', () => {
  const projects = [
    {
      id: 'macro-web',
      name: 'Macro Web',
      mountName: 'web',
      path: 'projects/macro-web',
      created_at: '2026-03-05T00:00:00.000Z',
      status: 'active' as const,
      userReadOnly: false,
      gitSetupState: 'ready' as const,
      isReadOnly: false,
      readOnlyReason: null,
      metadata: {
        description: '',
        tags: [],
        team_members: [],
        api_contracts: [],
        dependencies: [],
      },
    },
    {
      id: 'macro-api',
      name: 'Macro API',
      mountName: 'api',
      path: 'C:/dev/macro-api',
      created_at: '2026-03-05T00:00:00.000Z',
      status: 'active' as const,
      userReadOnly: false,
      gitSetupState: 'ready' as const,
      isReadOnly: false,
      readOnlyReason: null,
      metadata: {
        description: '',
        tags: [],
        team_members: [],
        api_contracts: [],
        dependencies: [],
      },
    },
  ];

  const projectGroups = [
    {
      id: 'macro-suite',
      name: 'Macro Suite',
      isOpen: true,
      projects,
    },
  ];

  beforeEach(() => {
    mock.restore();
  });

  it('uses the architect conversation group as the primary scope', async () => {
    const { resolveProjectExecutionContext } = await loadProjectExecutionContext();
    const context = resolveProjectExecutionContext({
      mode: 'Architect',
      projects,
      projectGroups,
      conversations: [
        {
          id: 'conv-1',
          title: 'Architect',
          description: '',
          scope_mode: 'Architect',
          task_id: null,
          group_id: 'macro-suite',
          project_id: 'macro-api',
          last_message: '',
          message_count: 0,
          updated_at: '2026-03-05T00:00:00.000Z',
          is_unread: false,
        },
      ],
      conversationId: 'conv-1',
      selectedGroupId: 'macro-suite',
      selectedProjectId: null,
    });

    expect(context.groupId).toBe('macro-suite');
    expect(context.groupName).toBe('Macro Suite');
    expect(context.projectId).toBe('macro-api');
    expect(context.projectIds).toEqual(['macro-web', 'macro-api']);
    expect(context.actionableProjectIds).toEqual(['macro-web', 'macro-api']);
    expect(context.contextProjectIds).toEqual([]);
    expect(context.focusedProjectId).toBe('macro-api');
    expect(context.virtualRootEnabled).toBe(true);
    expect(context.projectMounts).toEqual([
      {
        projectId: 'macro-web',
        groupId: 'macro-suite',
        mountName: 'web',
        displayName: 'Macro Web',
        workspacePath: 'projects/macro-web',
        isReadOnly: false,
        executionMode: 'git',
        executionModeReason: 'git_ready',
      },
      {
        projectId: 'macro-api',
        groupId: 'macro-suite',
        mountName: 'api',
        displayName: 'Macro API',
        workspacePath: 'C:/dev/macro-api',
        isReadOnly: false,
        executionMode: 'git',
        executionModeReason: 'git_ready',
      },
    ]);
    expect(context.workspacePathsByProjectId['macro-web']).toBe('projects/macro-web');
    expect(context.workspacePathsByProjectId['macro-api']).toBe('C:/dev/macro-api');
  });

  it('uses a selected standalone project as a ready single-project scope', async () => {
    const { resolveProjectExecutionContext } = await loadProjectExecutionContext();
    const standaloneProject = {
      ...projects[0],
      id: 'solo-app',
      name: 'Solo App',
      mountName: 'solo-app',
      path: '/repos/solo-app',
    };
    const context = resolveProjectExecutionContext({
      mode: 'Architect',
      projects: [standaloneProject],
      projectGroups: [],
      selectedGroupId: null,
      selectedProjectId: 'solo-app',
    });

    expect(context.groupId).toBeNull();
    expect(context.groupName).toBeNull();
    expect(context.projectId).toBe('solo-app');
    expect(context.projectIds).toEqual(['solo-app']);
    expect(context.actionableProjectIds).toEqual(['solo-app']);
    expect(context.focusedProjectId).toBe('solo-app');
    expect(context.virtualRootEnabled).toBe(false);
    expect(context.projectMounts).toEqual([
      {
        projectId: 'solo-app',
        groupId: null,
        mountName: 'solo-app',
        displayName: 'Solo App',
        workspacePath: '/repos/solo-app',
        isReadOnly: false,
        executionMode: 'git',
        executionModeReason: 'git_ready',
      },
    ]);
    expect(context.workspacePath).toBe('/repos/solo-app');
  });

  it('keeps a confirmed non-Git project read-only when direct editing is disabled', async () => {
    const { resolveProjectExecutionContext } = await loadProjectExecutionContext();
    const blockedProject = {
      ...projects[0],
      gitSetupState: 'not_git' as const,
      directEdit: false,
      isReadOnly: true,
    };
    const context = resolveProjectExecutionContext({
      mode: 'Implement',
      projects: [blockedProject],
      projectGroups: [],
      selectedProjectId: blockedProject.id,
    });

    expect(context.actionableProjectIds).toEqual([]);
    expect(context.contextProjectIds).toEqual([blockedProject.id]);
    expect(context.projectMounts[0]).toMatchObject({
      projectId: blockedProject.id,
      isReadOnly: true,
      executionMode: 'blocked',
    });
  });

  it('falls back to the selected project when an implement conversation has no task scope', async () => {
    const { resolveProjectExecutionContext } = await loadProjectExecutionContext();
    const context = resolveProjectExecutionContext({
      mode: 'Implement',
      projects,
      selectedProjectId: 'macro-web',
    });

    expect(context.groupId).toBeNull();
    expect(context.projectId).toBe('macro-web');
    expect(context.focusedProjectId).toBe('macro-web');
    expect(context.virtualRootEnabled).toBe(false);
    expect(context.actionableProjectIds).toEqual(['macro-web']);
    expect(context.contextProjectIds).toEqual([]);
    expect(context.projectMounts).toEqual([
      {
        projectId: 'macro-web',
        groupId: null,
        mountName: 'web',
        displayName: 'Macro Web',
        workspacePath: 'projects/macro-web',
        isReadOnly: false,
        executionMode: 'git',
        executionModeReason: 'git_ready',
      },
    ]);
    expect(context.defaultWorkspacePath).toBe('projects/macro-web');
  });

  it('uses durable conversation scope in chat mode and ignores global project selection', async () => {
    const { resolveProjectExecutionContext } = await loadProjectExecutionContext();
    const context = resolveProjectExecutionContext({
      mode: 'Chat',
      projects,
      projectGroups,
      selectedGroupId: 'macro-suite',
      selectedProjectId: 'macro-api',
      selectedTaskId: 'task-1',
      conversations: [
        {
          id: 'conv-1',
          title: 'Chat',
          description: '',
          scope_mode: 'Chat',
          task_id: null,
          group_id: 'macro-suite',
          project_id: 'macro-api',
          last_message: '',
          message_count: 0,
          updated_at: '2026-03-05T00:00:00.000Z',
          is_unread: false,
        },
      ],
      conversationId: 'conv-1',
    });

    expect(context).toEqual({
      groupId: 'macro-suite',
      groupName: 'Macro Suite',
      projectIds: ['macro-web', 'macro-api'],
      actionableProjectIds: ['macro-web', 'macro-api'],
      contextProjectIds: [],
      projectMounts: [
        {
          projectId: 'macro-web',
          groupId: 'macro-suite',
          mountName: 'web',
          displayName: 'Macro Web',
          workspacePath: 'projects/macro-web',
          isReadOnly: false,
          executionMode: 'git',
          executionModeReason: 'git_ready',
        },
        {
          projectId: 'macro-api',
          groupId: 'macro-suite',
          mountName: 'api',
          displayName: 'Macro API',
          workspacePath: 'C:/dev/macro-api',
          isReadOnly: false,
          executionMode: 'git',
          executionModeReason: 'git_ready',
        },
      ],
      focusedProjectId: 'macro-api',
      virtualRootEnabled: true,
      workspacePathsByProjectId: {
        'macro-web': 'projects/macro-web',
        'macro-api': 'C:/dev/macro-api',
      },
      defaultWorkspacePath: 'C:/dev/macro-api',
      projectId: 'macro-api',
      projectName: 'Macro API',
      taskId: null,
      branchName: null,
      workspacePath: 'C:/dev/macro-api',
    });
  });

  it('keeps an unscoped chat detached even when a project is selected globally', async () => {
    const { resolveProjectExecutionContext } = await loadProjectExecutionContext();
    const context = resolveProjectExecutionContext({
      mode: 'Chat',
      projects,
      projectGroups,
      selectedGroupId: 'macro-suite',
      selectedProjectId: 'macro-api',
      conversations: [
        {
          id: 'conv-1',
          title: 'Chat',
          description: '',
          scope_mode: 'Chat',
          task_id: null,
          group_id: null,
          project_id: null,
          last_message: '',
          message_count: 0,
          updated_at: '2026-03-05T00:00:00.000Z',
          is_unread: false,
        },
      ],
      conversationId: 'conv-1',
    });

    expect(context.projectIds).toEqual([]);
    expect(context.projectId).toBeNull();
    expect(context.workspacePath).toBeNull();
  });

  it('falls back to the primary project of the selected group when no focus repo is set', async () => {
    const { resolveProjectExecutionContext } = await loadProjectExecutionContext();
    const context = resolveProjectExecutionContext({
      mode: 'Architect',
      projects,
      projectGroups,
      selectedGroupId: 'macro-suite',
      selectedProjectId: null,
    });

    expect(context.groupId).toBe('macro-suite');
    expect(context.projectId).toBe('macro-web');
    expect(context.focusedProjectId).toBe('macro-web');
    expect(context.virtualRootEnabled).toBe(true);
    expect(context.actionableProjectIds).toEqual(['macro-web', 'macro-api']);
    expect(context.contextProjectIds).toEqual([]);
    expect(context.defaultWorkspacePath).toBe('projects/macro-web');
  });

  it('gives a former Operate conversation no project to act on', async () => {
    const { resolveProjectExecutionContext } = await loadProjectExecutionContext();
    const context = resolveProjectExecutionContext({
      mode: 'Chat',
      projects,
      projectGroups,
      conversations: [{
        id: 'old', title: 'Old task', scope_mode: 'Implement', task_id: 'task-1', project_id: projects[0].id,
        group_id: null, last_message: '', message_count: 1, updated_at: '2026-01-01T00:00:00.000Z', is_unread: false,
      }],
      conversationId: 'old',
    });
    expect(context).toMatchObject({ taskId: 'task-1', projectId: null, projectIds: [], projectMounts: [], workspacePath: null });
  });
});
