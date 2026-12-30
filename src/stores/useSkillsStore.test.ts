import { createLifecycleScope } from '../services/lifecycleScope';
import { afterEach, describe, expect, it, mock } from 'bun:test';
import type { SkillManifest, SkillScriptRunRequest } from '../types';

const PROJECT_ROOT = {
  projectId: 'project-1',
  projectName: 'Web',
  path: '/repos/web',
};

const buildSkill = (
  id: string,
  overrides: Partial<SkillManifest> = {},
): SkillManifest => ({
  id,
  name: id.startsWith('project:')
    ? id.split(':').at(-2) ?? 'skill'
    : id.split(':').at(-2) ?? id.split(':').at(-1) ?? 'skill',
  description: 'Reusable agent guidance',
  rootPath: `/skills/${id.replaceAll(':', '-')}`,
  skillFilePath: `/skills/${id.replaceAll(':', '-')}/SKILL.md`,
  source: id.startsWith('project:')
    ? {
        kind: 'project',
        namespace: (id.split(':')[2] as SkillManifest['source']['namespace']) ?? 'agents',
        projectId: 'project-1',
        projectName: 'Web',
        rootPath: '/repos/web',
        skillRootPath: '/repos/web/.agents/skills',
      }
    : {
        kind: 'global',
        namespace: (id.split(':')[1] as SkillManifest['source']['namespace']) ?? 'agents',
        projectId: null,
        projectName: null,
        rootPath: '/Users/test/.agents/skills',
        skillRootPath: '/Users/test/.agents/skills',
      },
  resources: [{ path: 'references/style.md', kind: 'reference', sizeBytes: 12 }],
  scripts: [{ path: 'scripts/check.sh', kind: 'script', sizeBytes: 20 }],
  contentHash: `sha256:test-${id}`,
  validationErrors: [],
  isValid: true,
  ...overrides,
});

let importCounter = 0;
let configuredPermissions: Record<string, unknown> = {};

const loadSkillsStore = async (skills: SkillManifest[]) => {
  mock.restore();

  const stored = JSON.parse(localStorage.getItem('macro_skill_settings') ?? '{}') as {
    skills?: Record<string, Record<string, unknown>>;
  };
  configuredPermissions = Object.fromEntries(
    Object.entries(stored.skills ?? {}).map(([id, value]) => {
      const skill = skills.find((candidate) => candidate.id === id);
      const scriptsEnabled = value.scriptsEnabled === true;
      return [
        id,
        {
          enabled: value.enabled === true,
          scriptsEnabled,
          ...(scriptsEnabled && skill?.contentHash
            ? {
                trust: {
                  contentHash: skill.contentHash,
                  grantedAt: '2026-08-20T12:00:00Z',
                  grantedBy: 'user',
                },
              }
            : {}),
        },
      ];
    }),
  );

  const services = {
    listSkills: mock(async (data?: { projectRoots?: unknown[] }) => ({
      skills,
      projectRoots: data?.projectRoots ?? [],
    })),
    getSkill: mock(async ({ skillId }: { skillId: string }) => ({
      skill: skills.find((skill) => skill.id === skillId) ?? buildSkill(skillId),
      body: '# Instructions\nUse the project style.',
    })),
    installSkillFromLocalPath: mock(async () => skills[0]),
    createSkillTemplate: mock(async () => ({
      skill: skills[0],
      folderPath: skills[0]?.rootPath ?? '/skills/new-skill',
      skillFilePath: skills[0]?.skillFilePath ?? '/skills/new-skill/SKILL.md',
    })),
    openSkillLocation: mock(async () => undefined),
    readSkillResource: mock(async () => ({
      skillId: skills[0]?.id ?? 'global:missing',
      path: 'references/style.md',
      content: 'Use concise UI copy.',
    })),
    runSkillScript: mock(async (_request: SkillScriptRunRequest & { workspacePath?: string | null }) => ({
      skillId: skills[0]?.id ?? 'global:missing',
      scriptPath: 'scripts/check.sh',
      stdout: 'ok',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      truncated: false,
    })),
  };

  mock.module('../services', () => ({ services }));
  mock.module('./useConfigStore', () => ({
    selectEffectiveConfigDocument: (
      snapshot: { effective?: Record<string, unknown> } | null,
      kind: string,
    ) => snapshot?.effective?.[kind] ?? null,
    useConfigStore: {
      getState: () => ({
        snapshot: {
          effective: {
            skills: { permissions: configuredPermissions },
          },
        },
      }),
    },
  }));
  const patchUserConfigTopLevel = mock(async (_kind: string, key: string, value: unknown) => {
    if (key === 'permissions') {
      configuredPermissions = value as Record<string, unknown>;
    }
    return { status: 'applied' };
  });
  mock.module('../services/configDocuments', () => ({ patchUserConfigTopLevel }));

  importCounter += 1;
  const module = await import(`./useSkillsStore.ts?skills-store-test=${importCounter}`);
  return { useSkillsStore: module.useSkillsStore, services, patchUserConfigTopLevel };
};

describe('useSkillsStore', () => {
  afterEach(() => {
    localStorage.clear();
    mock.restore();
  });

  for (const method of ['loadSettings', 'refreshSkills'] as const) {
    it(`does not apply a stopped ${method} response`, async () => {
      const { useSkillsStore, services } = await loadSkillsStore([]);
      const scope = createLifecycleScope();
      let release!: () => void;
      services.listSkills.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        return { skills: [buildSkill('global:agents:late')], projectRoots: [] };
      });
      const loading = useSkillsStore.getState()[method](scope).catch((error: unknown) => error);
      scope.stop();
      release();
      expect((await loading).name).toBe('LifecycleStoppedError');
      expect(useSkillsStore.getState().skills).toEqual([]);
    });
  }

  it('loads persisted settings without naming a project root', async () => {
    const skill = buildSkill('project:project-1:agents:docs:aaa111', { name: 'docs' });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          [skill.id]: { enabled: true, scriptsEnabled: true, extraLegacyFlag: false },
        },
      }),
    );
    const { useSkillsStore, services } = await loadSkillsStore([skill]);

    await useSkillsStore.getState().loadSettings();

    expect(services.listSkills.mock.calls[0]?.[0]).toBeUndefined();
    expect(useSkillsStore.getState().getEnabledSkills()).toEqual([skill]);
    expect(useSkillsStore.getState().getSkillSettings(skill.id)).toMatchObject({
      enabled: true,
      scriptsEnabled: true,
      trust: { contentHash: skill.contentHash },
    });
    expect(configuredPermissions[skill.id]).toMatchObject({
      enabled: true,
      scriptsEnabled: true,
      trust: { contentHash: skill.contentHash },
    });
  });

  it('enables the discovered skill after import, with scripts disabled', async () => {
    const skill = buildSkill('global:agents:formatter:aaa111', {
      name: 'formatter', location: { kind: 'local', uri: '/real/formatter' },
    });
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    const installed = { ...skill, id: 'global:global-default:formatter', rootPath: '/real/formatter' };
    services.installSkillFromLocalPath.mockImplementationOnce(async () => installed);

    const result = await useSkillsStore.getState().installSkillFromLocalPath('/tmp/formatter');
    expect(result).toEqual({ status: 'activated', skill });
    expect(configuredPermissions[installed.id]).toBeUndefined();

    expect(services.installSkillFromLocalPath).toHaveBeenCalledWith({
      sourcePath: '/tmp/formatter',
    });
    expect(useSkillsStore.getState().getSkillSettings(skill.id)).toEqual({
      enabled: true,
      scriptsEnabled: false,
    });
    expect(configuredPermissions[skill.id]).toMatchObject({
      enabled: true,
      scriptsEnabled: false,
    });
  });

  it('does not enable a different copy or a changed skill when refreshing after installation', async () => {
    const installed = buildSkill('global:global-default:formatter', { name: 'formatter' });
    const copy = { ...installed, rootPath: '/other/formatter', skillFilePath: '/other/formatter/SKILL.md' };
    const changed = { ...installed, id: 'global:agents:formatter', contentHash: 'changed' };
    const { useSkillsStore, services } = await loadSkillsStore([copy, changed]);
    services.installSkillFromLocalPath.mockImplementationOnce(async () => installed);

    expect(await useSkillsStore.getState().installSkillFromLocalPath('/tmp/formatter'))
      .toEqual({ status: 'installed', reason: 'source' });
    expect(useSkillsStore.getState().skills).toEqual([copy, changed]);
    expect(useSkillsStore.getState().lastError).toBeNull();
    expect(configuredPermissions).toEqual({});
  });

  it('distinguishes a failed copy from refresh and permission failures after a successful copy', async () => {
    const skill = buildSkill('global:agents:demo');
    const { useSkillsStore, services, patchUserConfigTopLevel } = await loadSkillsStore([skill]);
    const install = () => useSkillsStore.getState().installSkillFromLocalPath('/tmp/demo');
    const reject = async () => { throw new Error('Failure'); };
    services.installSkillFromLocalPath.mockImplementationOnce(reject);
    expect(await install()).toEqual({ status: 'failed', error: 'Failure' });
    services.listSkills.mockImplementationOnce(reject);
    expect(await install()).toEqual({ status: 'installed', reason: 'refresh', error: 'Failure', skill });
    patchUserConfigTopLevel.mockImplementationOnce(reject);
    expect(await install()).toEqual({ status: 'installed', reason: 'permission', error: 'Failure' });
    expect(useSkillsStore.getState().getSkillSettings(skill.id).enabled).toBe(false);
    expect(useSkillsStore.getState().saving).toBe(false);
  });

  it('keeps healthy skills available and clears source errors on a successful refresh', async () => {
    const skill = buildSkill('global:agents:demo');
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    services.listSkills.mockImplementationOnce(async () => ({
      skills: [skill], sourceErrors: { team: 'Failed to read' }, projectRoots: [],
    }));
    await useSkillsStore.getState().loadSettings();
    expect(useSkillsStore.getState().sourceErrors).toEqual({ team: 'Failed to read' });
    expect(useSkillsStore.getState().skills).toEqual([skill]);
    await useSkillsStore.getState().refreshSkills();
    expect(useSkillsStore.getState().sourceErrors).toEqual({});
  });

  it('creates skill templates with a destination and opens skill locations through the service', async () => {
    const skill = buildSkill('global:agents:new-skill', {
      name: 'new-skill',
    });
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    services.createSkillTemplate.mockImplementationOnce(async () => ({
      skill: { ...skill, id: 'global:global-default:new-skill' },
      folderPath: skill.rootPath!,
      skillFilePath: skill.skillFilePath!,
    }));

    const created = await useSkillsStore.getState().createSkillTemplate({
      name: 'new-skill',
      description: 'Use when Macro needs focused guidance.',
      destinationKind: 'global',
    });
    expect(created).toEqual({ status: 'activated', skill });
    if (created.status !== 'activated') throw new Error('Missing created skill');
    const opened = await useSkillsStore.getState().openSkillLocation(created.skill.id, 'skillFile');
    expect(services.createSkillTemplate).toHaveBeenCalledWith({
      name: 'new-skill',
      description: 'Use when Macro needs focused guidance.',
      destinationKind: 'global',
    });
    expect(useSkillsStore.getState().getSkillSettings(skill.id)).toEqual({
      enabled: true,
      scriptsEnabled: false,
    });
    expect(services.openSkillLocation).toHaveBeenCalledWith({
      skillId: skill.id,
      target: 'skillFile',
    });
    expect(opened).toBe(true);
  });

  it('removes the previous trust grant when script permission is revoked', async () => {
    const skill = buildSkill('global:agents:formatter');
    const { useSkillsStore } = await loadSkillsStore([skill]);
    const store = useSkillsStore.getState();
    await store.loadSettings();
    await store.setSkillScriptsEnabled(skill.id, true);
    expect(store.getSkillSettings(skill.id).trust?.contentHash).toBe(skill.contentHash);
    await store.setSkillScriptsEnabled(skill.id, false);
    expect(configuredPermissions[skill.id]).toEqual({ enabled: false, scriptsEnabled: false });
  });

  it('restores persisted permissions when saving fails and preserves newer changes', async () => {
    const skill = buildSkill('global:agents:formatter');
    const { useSkillsStore, patchUserConfigTopLevel } = await loadSkillsStore([skill]);
    const store = useSkillsStore.getState();
    await store.loadSettings();
    await store.setSkillEnabled(skill.id, true);
    const reject = async () => { throw new Error('Write failed'); };
    patchUserConfigTopLevel.mockImplementationOnce(reject);
    await store.setSkillScriptsEnabled(skill.id, true);
    expect(store.getSkillSettings(skill.id)).toEqual({ enabled: true, scriptsEnabled: false });
    expect(useSkillsStore.getState().lastError).toBe('Write failed');

    patchUserConfigTopLevel.mockImplementationOnce(reject);
    await Promise.all([store.setSkillEnabled(skill.id, true), store.setSkillEnabled(skill.id, false)]);
    expect(store.getSkillSettings(skill.id).enabled).toBe(false);
    expect(useSkillsStore.getState().lastError).toBeNull();
  });

  it('reports failure without refreshing when creation itself fails', async () => {
    const { useSkillsStore, services } = await loadSkillsStore([]);
    services.createSkillTemplate.mockRejectedValueOnce(new Error('Folder already exists'));

    const created = await useSkillsStore.getState().createSkillTemplate({
      name: 'new-skill',
      description: 'Reusable guidance',
      destinationKind: 'global',
    });

    expect(created).toEqual({ status: 'failed', error: 'Folder already exists' });
    expect(useSkillsStore.getState().saving).toBe(false);
    expect(services.listSkills).not.toHaveBeenCalled();
  });

  it('keeps the created skill and retries only the catalog after a refresh failure', async () => {
    const skill = buildSkill('global:agents:new-skill:aaa111');
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    services.listSkills.mockRejectedValueOnce(new Error('Catalog unavailable'));

    const created = await useSkillsStore.getState().createSkillTemplate({
      name: skill.name,
      description: skill.description,
      destinationKind: 'global',
    });

    expect(created).toEqual({ status: 'installed', reason: 'refresh', skill, error: 'Catalog unavailable' });
    expect(useSkillsStore.getState().saving).toBe(false);
    expect(configuredPermissions[skill.id]).toBeUndefined();

    await useSkillsStore.getState().refreshSkills();
    expect(useSkillsStore.getState().skills).toEqual([skill]);
    expect(services.listSkills).toHaveBeenCalledTimes(2);
    expect(services.createSkillTemplate).toHaveBeenCalledTimes(1);
  });

  it('activates instructions and reads resources only for enabled valid skills', async () => {
    const skill = buildSkill('project:project-1:agents:docs:aaa111', { name: 'docs' });
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    await useSkillsStore.getState().loadSettings();

    const disabledActivation = await useSkillsStore
      .getState()
      .activateSkill(skill.id, 'conversation-1');
    expect(disabledActivation).toContain('disabled');

    useSkillsStore.getState().setSkillEnabled(skill.id, true);
    const activation = await useSkillsStore.getState().activateSkill(skill.id, 'conversation-1');
    const resource = await useSkillsStore.getState().readSkillResource(
      skill.id,
      'references/style.md',
    );

    expect(activation).toContain('# Instructions');
    expect(resource).toBe('Use concise UI copy.');
    expect(services.getSkill).toHaveBeenCalledWith({
      skillId: skill.id,
    });
    expect(services.readSkillResource).toHaveBeenCalledWith({
      skillId: skill.id,
      resourcePath: 'references/style.md',
    });
    expect(useSkillsStore.getState().activationsByConversationId['conversation-1']?.[0])
      .toMatchObject({ skillId: skill.id });
  });

  it('blocks script execution until the skill is enabled and scripts are enabled', async () => {
    const skill = buildSkill('project:project-1:agents:runner:aaa111', { name: 'runner' });
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    await useSkillsStore.getState().loadSettings();

    expect(await useSkillsStore.getState().runSkillScript({
      skillId: skill.id,
      scriptPath: 'scripts/check.sh',
    })).toContain('disabled');

    useSkillsStore.getState().setSkillScriptsEnabled(skill.id, true);
    expect(await useSkillsStore.getState().runSkillScript({
      skillId: skill.id,
      scriptPath: 'scripts/check.sh',
    })).toContain('disabled');

    useSkillsStore.getState().setSkillScriptsEnabled(skill.id, false);
    useSkillsStore.getState().setSkillEnabled(skill.id, true);
    expect(await useSkillsStore.getState().runSkillScript({
      skillId: skill.id,
      scriptPath: 'scripts/check.sh',
    })).toContain('Scripts are disabled for this skill');

    useSkillsStore.getState().setSkillScriptsEnabled(skill.id, true);
    const result = await useSkillsStore.getState().runSkillScript({
      skillId: skill.id,
      scriptPath: 'scripts/check.sh',
      args: ['--fix'],
      allowWorkspace: false,
    });

    expect(result).toContain('STDOUT:\nok');
    expect(services.runSkillScript).toHaveBeenCalledWith({
      skillId: skill.id,
      scriptPath: 'scripts/check.sh',
      args: ['--fix'],
      allowWorkspace: false,
    });
  });

  it('rejects workspace access, whatever workspace was captured', async () => {
    const skill = buildSkill('global:agents:runner:aaa111');
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    await useSkillsStore.getState().loadSettings();
    await useSkillsStore.getState().setSkillEnabled(skill.id, true);
    await useSkillsStore.getState().setSkillScriptsEnabled(skill.id, true);
    for (const executionContext of [
      undefined,
      { projectId: PROJECT_ROOT.projectId, workspacePath: null },
      { projectId: 'removed-project', workspacePath: '/worktrees/removed' },
    ]) {
      await expect(useSkillsStore.getState().runSkillScriptResult({
        skillId: skill.id, scriptPath: 'scripts/check.sh', allowWorkspace: true,
        executionContext,
      })).rejects.toThrow(/workspace|project/i);
    }
    expect(services.runSkillScript).not.toHaveBeenCalled();
  });

  it('requests the temporary directory when workspace access is disabled', async () => {
    const skill = buildSkill('global:agents:runner:aaa111');
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    await useSkillsStore.getState().loadSettings();
    await useSkillsStore.getState().setSkillEnabled(skill.id, true);
    await useSkillsStore.getState().setSkillScriptsEnabled(skill.id, true);
    await useSkillsStore.getState().runSkillScriptResult({
      skillId: skill.id, scriptPath: 'scripts/check.sh', allowWorkspace: false,
      executionContext: { projectId: 'removed-project', workspacePath: '/worktrees/deleted' },
    });
    expect(services.runSkillScript).toHaveBeenCalledWith({
      skillId: skill.id, scriptPath: 'scripts/check.sh', allowWorkspace: false,
    });
  });

  it('uses permission snapshots as a floor and live settings as a revocation veto', async () => {
    const skill = buildSkill('project:project-1:agents:runner:aaa111', { name: 'runner' });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          [skill.id]: { enabled: true, scriptsEnabled: false },
        },
      }),
    );
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    await useSkillsStore.getState().loadSettings();

    const beforeGrant = useSkillsStore
      .getState()
      .createSkillPermissionSnapshot('conversation-1', 'turn-1');
    useSkillsStore.getState().setSkillScriptsEnabled(skill.id, true);

    expect(useSkillsStore.getState().getRunnableSkillIds()).toEqual([skill.id]);
    expect(useSkillsStore.getState().getRunnableSkillIds({
      permissionSnapshot: beforeGrant,
    })).toEqual([]);
    expect(await useSkillsStore.getState().runSkillScript({
      skillId: skill.id,
      scriptPath: 'scripts/check.sh',
    }, beforeGrant)).toContain('when this turn started');

    const afterGrant = useSkillsStore
      .getState()
      .createSkillPermissionSnapshot('conversation-1', 'turn-2');
    expect(useSkillsStore.getState().getRunnableSkillIds({
      permissionSnapshot: afterGrant,
    })).toEqual([skill.id]);

    useSkillsStore.getState().setSkillScriptsEnabled(skill.id, false);
    expect(await useSkillsStore.getState().runSkillScript({
      skillId: skill.id,
      scriptPath: 'scripts/check.sh',
    }, afterGrant)).toContain('Scripts are disabled for this skill');
    expect(services.runSkillScript).not.toHaveBeenCalled();
  });

  it('refuses ambiguous explicit name mentions', async () => {
    const projectSkill = buildSkill('project:project-1:agents:docs:aaa111', { name: 'docs' });
    const globalSkill = buildSkill('global:agents:docs:bbb222', { name: 'docs' });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          [projectSkill.id]: { enabled: true, scriptsEnabled: false },
          [globalSkill.id]: { enabled: true, scriptsEnabled: false },
        },
      }),
    );
    const { useSkillsStore } = await loadSkillsStore([projectSkill, globalSkill]);

    await useSkillsStore.getState().loadSettings();

    expect(useSkillsStore.getState().findEnabledSkillByName('docs')).toBeNull();
    expect(useSkillsStore.getState().resolveEnabledSkillMentions('Use $docs')).toEqual([]);

    const preparation = await useSkillsStore.getState().prepareSkillsForTurn({
      conversationId: 'conversation-1',
      content: 'Use $docs',
      toolsAvailable: true,
    });
    expect(preparation.systemInstructionBlocks).toEqual([]);
    expect(preparation.warnings[0]).toContain('ambiguous');
  });

  it('uses effective skills by name while allowing shadowed skills by exact id', async () => {
    const projectSkill = buildSkill('project:project-1:agents:docs:aaa111', { name: 'docs' });
    const globalSkill = buildSkill('global:agents:docs:bbb222', {
      name: 'docs',
      shadowedBySkillId: projectSkill.id,
    });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          [projectSkill.id]: { enabled: true, scriptsEnabled: false },
          [globalSkill.id]: { enabled: true, scriptsEnabled: false },
        },
      }),
    );
    const { useSkillsStore, services } = await loadSkillsStore([projectSkill, globalSkill]);

    await useSkillsStore.getState().loadSettings();

    expect(useSkillsStore.getState().getEnabledSkills()).toEqual([projectSkill]);
    expect(useSkillsStore.getState().findEnabledSkillByName('docs')).toEqual(projectSkill);
    expect(useSkillsStore.getState().findEnabledSkillByName(globalSkill.id)).toEqual(globalSkill);
    expect(useSkillsStore.getState().resolveEnabledSkillMentions('Use $docs')).toEqual([projectSkill]);

    useSkillsStore.getState().setSkillScriptsEnabled(projectSkill.id, true);
    useSkillsStore.getState().setSkillScriptsEnabled(globalSkill.id, true);
    expect(useSkillsStore.getState().getRunnableSkillIds()).toEqual([projectSkill.id]);
    expect(useSkillsStore.getState().getRunnableSkillIds({ includeShadowed: true })).toEqual([
      projectSkill.id,
      globalSkill.id,
    ]);

    const preparation = await useSkillsStore.getState().prepareSkillsForTurn({
      conversationId: 'conversation-1',
      content: 'Use the selected docs skill.',
      contextRefs: [
        {
          id: globalSkill.id,
          kind: 'skill',
          title: globalSkill.name,
          skillFilePath: globalSkill.skillFilePath,
          source: globalSkill.source,
        },
      ],
      toolsAvailable: true,
    });

    expect(services.getSkill).toHaveBeenCalledWith({
      skillId: globalSkill.id,
    });
    expect(preparation.explicitSkillIds).toEqual([globalSkill.id]);
    expect(preparation.systemInstructionBlocks[0]).toContain(`Shadowed by: ${projectSkill.id}`);
  });

  it('resolves enabled skill mentions from dollar and bracket syntax without duplicates', async () => {
    const skill = buildSkill('global:agents:test-skill:aaa111', { name: 'test-skill' });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          [skill.id]: { enabled: true, scriptsEnabled: false },
        },
      }),
    );
    const { useSkillsStore } = await loadSkillsStore([skill]);

    await useSkillsStore.getState().loadSettings();

    expect(
      useSkillsStore
        .getState()
        .resolveEnabledSkillMentions('Use $test-skill then [skill: test-skill]')
    ).toEqual([skill]);
  });

  it('does not import legacy skill settings', async () => {
    const skill = buildSkill('global:agents:formatter:aaa111', { name: 'formatter' });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          'global:formatter': { enabled: true, scriptsEnabled: true },
        },
      }),
    );
    const { useSkillsStore } = await loadSkillsStore([skill]);

    await useSkillsStore.getState().loadSettings();

    expect(useSkillsStore.getState().getSkillSettings(skill.id)).toEqual({
      enabled: false,
      scriptsEnabled: false,
    });
  });

  it('preloads explicit structured skill refs by id and path', async () => {
    const skill = buildSkill('global:agents:test-skill:aaa111', { name: 'test-skill' });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          [skill.id]: { enabled: true, scriptsEnabled: false },
        },
      }),
    );
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    await useSkillsStore.getState().loadSettings();

    const preparation = await useSkillsStore.getState().prepareSkillsForTurn({
      conversationId: 'conversation-1',
      content: '[skill: test-skill] use it',
      contextRefs: [
        {
          id: skill.id,
          kind: 'skill',
          title: skill.name,
          skillFilePath: skill.skillFilePath,
          source: skill.source,
        },
      ],
      toolsAvailable: false,
    });

    expect(services.getSkill).toHaveBeenCalledWith({
      skillId: skill.id,
    });
    expect(preparation.explicitSkillIds).toEqual([skill.id]);
    expect(preparation.systemInstructionBlocks[0]).toContain('<skill_content');
    expect(preparation.systemInstructionBlocks[0]).toContain('# Instructions');
    expect(preparation.toolsAvailable).toBe(false);
  });

  it('preloads remote manifests without local paths using content hash and location', async () => {
    const skill = buildSkill('remote:registry:agents:remote-docs:abc123', {
      name: 'remote-docs',
      rootPath: null,
      skillFilePath: null,
      location: { kind: 'remote', uri: 'macro://registry/remote-docs' },
      contentHash: 'hash-remote-docs',
      source: {
        kind: 'global',
        namespace: 'agents',
        projectId: null,
        projectName: null,
        rootPath: 'macro://registry',
        skillRootPath: 'macro://registry/skills',
      },
    });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          [skill.id]: { enabled: true, scriptsEnabled: false },
        },
      }),
    );
    const { useSkillsStore, services } = await loadSkillsStore([skill]);
    await useSkillsStore.getState().loadSettings();

    const preparation = await useSkillsStore.getState().prepareSkillsForTurn({
      conversationId: 'conversation-1',
      content: '[skill: remote-docs] use it',
      contextRefs: [
        {
          id: skill.id,
          kind: 'skill',
          title: skill.name,
          contentHash: skill.contentHash,
          location: skill.location,
          source: skill.source,
        },
      ],
      toolsAvailable: false,
    });

    expect(services.getSkill).toHaveBeenCalledWith({
      skillId: skill.id,
    });
    expect(preparation.explicitSkillIds).toEqual([skill.id]);
    expect(preparation.systemInstructionBlocks[0]).toContain('location_kind="remote"');
    expect(preparation.systemInstructionBlocks[0]).toContain('content_hash="hash-remote-docs"');

    await useSkillsStore.getState().prepareSkillsForTurn({
      conversationId: 'conversation-1',
      content: '[skill: remote-docs] use it again',
      contextRefs: [
        {
          id: skill.id,
          kind: 'skill',
          title: skill.name,
          contentHash: skill.contentHash,
          location: skill.location,
          source: skill.source,
        },
      ],
      toolsAvailable: false,
    });

    expect(services.getSkill).toHaveBeenCalledTimes(1);
  });

  it('loads a non-ambiguous bracket mention even when native tools are unavailable', async () => {
    const skill = buildSkill('global:agents:test-skill:aaa111', { name: 'test-skill' });
    localStorage.setItem(
      'macro_skill_settings',
      JSON.stringify({
        version: 1,
        skills: {
          [skill.id]: { enabled: true, scriptsEnabled: false },
        },
      }),
    );
    const { useSkillsStore } = await loadSkillsStore([skill]);
    await useSkillsStore.getState().loadSettings();

    const preparation = await useSkillsStore.getState().prepareSkillsForTurn({
      conversationId: 'conversation-1',
      content: '[skill: test-skill] use it',
      toolsAvailable: false,
    });

    expect(preparation.explicitSkillIds).toEqual([skill.id]);
    expect(preparation.systemInstructionBlocks[0]).toContain('Skill: test-skill');
  });
});
