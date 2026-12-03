import { afterEach,beforeEach,describe,expect,it,mock,spyOn } from 'bun:test';
import { createEmptyBlueprintDocument } from './agsdl/design';
import { DEFAULT_NEW_PLAN_LABEL } from './architectPlanPresentation';
import { installArchitectPlanPorts,type ArchitectPlanServiceAppState } from './architectPlanReadContext';
import type { ArchitectPlanRecord,ArchitectPlanSummary } from './architectPlanService';
import { getIndexPath, getPlanJsonPath, getPlanManifestPath, localIndexKey, localPlanKey } from './architectPlanReadModel';
import type { WorkspaceScope } from './tauriIpc';
import type { ValidProjectRegistrySnapshot } from './validProjectRegistry';
const actualTauriIpc = await import('./tauriIpc');
const registerAppStateGetter = (getAppState: () => unknown) => installArchitectPlanPorts({
  getAppState: () => getAppState() as ArchitectPlanServiceAppState,
});

interface LocalStorageMock {
  clear: () => void;
  getItem: (key: string) => string | null;
  key: (index: number) => string | null;
  removeItem: (key: string) => void;
  setItem: (key: string, value: string) => void;
  readonly length: number;
}

const createLocalStorageMock = (): LocalStorageMock => {
  const store = new Map<string, string>();

  return {
    clear: () => store.clear(),
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    key: (index) => Array.from(store.keys())[index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
    get length() {
      return store.size;
    },
  };
};

const branchName = 'develop';
let importCounter = 0;

interface LoadArchitectPlanServiceOptions {
  tauriAvailable?: boolean;
  appSettings?: Map<string, string>;
  filesByWorkspacePath?: Record<string, Record<string, string>>;
  registrySnapshot?: ValidProjectRegistrySnapshot;
  workspaceRoot?: string;
  macroBranchCommitIfDirty?: typeof actualTauriIpc.macroBranchCommitIfDirty;
  workspaceArchitectListPlans?: typeof actualTauriIpc.workspaceArchitectListPlans;
  workspaceArchitectActivatePlanHead?: typeof actualTauriIpc.workspaceArchitectActivatePlanHead;
  workspaceArchitectActivatePlanChat?: typeof actualTauriIpc.workspaceArchitectActivatePlanChat;
  workspaceScopeCalls?: Array<{
    operation: string;
    workspaceScope?: WorkspaceScope;
  }>;
  readPaths?: string[];
  failDelete?: (path: string) => boolean;
  onDevelopmentGitCall?: (command: string) => never;
  failWriteOnce?: (params: {
    path: string;
    workspacePath?: string | null;
    workspaceScope?: WorkspaceScope;
  }) => boolean;
}

const registerArchitectPlanMocks = (options: LoadArchitectPlanServiceOptions = {}) => {
  mock.restore();
  const appSettings = options.appSettings ?? new Map<string, string>();
  const configDocuments = new Map(['runtime', 'settings', 'agents', 'providers', 'tools', 'skills', 'git'].map((kind) => [kind, {
    kind,
    scope: { type: 'user' },
    value: { $schema: `./schemas/v1/${kind}.schema.json`, schemaVersion: 1 } as Record<string, unknown>,
    etag: `${kind}-etag-0`,
    readOnly: false,
    invalid: false,
    filePath: `${kind}.json`,
    diagnostics: [],
  }]));
  let configRevision = 0;
  let writeFailureTriggered = false;
  const workspaceFilesByWorkspacePath = options.filesByWorkspacePath ?? {};
  const normalizeMockPath = (value: string): string =>
    value.replace(/\\/g, '/').replace(/\/+$/, '');
  const listWorkspaceDir = (workspacePath: string, dirPath: string) => {
    const workspaceFiles = workspaceFilesByWorkspacePath[workspacePath] ?? {};
    const normalizedDirPath = normalizeMockPath(dirPath);
    const prefix = normalizedDirPath.length > 0 ? `${normalizedDirPath}/` : '';
    const entries = new Map<
      string,
      {
        path: string;
        relative_path: string;
        name: string;
        kind: string;
        is_hidden: boolean;
        is_readonly: boolean;
      }
    >();

    Object.keys(workspaceFiles).forEach((rawPath) => {
      const normalizedPath = normalizeMockPath(rawPath);
      if (!normalizedPath.startsWith(prefix)) {
        return;
      }

      const remainder = normalizedPath.slice(prefix.length);
      if (!remainder) {
        return;
      }

      const [name, ...rest] = remainder.split('/').filter(Boolean);
      if (!name || entries.has(name)) {
        return;
      }

      entries.set(name, {
        path: `${normalizedDirPath}/${name}`,
        relative_path: name,
        name,
        kind: rest.length > 0 ? 'directory' : 'file',
        is_hidden: name.startsWith('.'),
        is_readonly: false,
      });
    });

    return Array.from(entries.values());
  };
  const tauriModule = () => ({
    ...actualTauriIpc,
    ...(options.onDevelopmentGitCall && Object.fromEntries([
      'gitBranchCreate', 'gitBranchDelete', 'gitBranchWorktreeCreate', 'gitBranchWorktreeRemove',
      'gitWorktreeCreate', 'gitWorktreeRemove', 'gitWorkflowCleanup',
    ].map(command => [command, () => options.onDevelopmentGitCall!(command)]))),
    aiGetDevProviderOverrides: async () => null,
    isTauriAvailable: () => options.tauriAvailable === true,
    configGetDocument: async (kind: string) => configDocuments.get(kind),
    configGetSnapshot: async () => ({
      schemaVersion: 1,
      effective: Object.fromEntries(
        [...configDocuments.entries()].map(([kind, document]) => [kind, document.value]),
      ),
      documents: [...configDocuments.values()],
      provenance: [],
      diagnostics: [],
      pendingRestartPaths: [],
    }),
    configListPendingChanges: async () => [],
    configApplyPatch: async (request: {
      kind: string;
      patch: Array<{ op: string; path: string; value?: unknown }>;
    }) => {
      const current = configDocuments.get(request.kind);
      if (!current) throw new Error(`Missing configuration document ${request.kind}`);
      const value = { ...current.value };
      for (const operation of request.patch) {
        const key = operation.path.replace(/^\//, '').replaceAll('~1', '/').replaceAll('~0', '~');
        if (operation.op === 'remove') delete value[key];
        else value[key] = operation.value;
      }
      configRevision += 1;
      const document = { ...current, value, etag: `${request.kind}-etag-${configRevision}` };
      configDocuments.set(request.kind, document);
      return {
        status: 'applied',
        document,
        pendingChange: null,
        restartRequired: false,
      };
    },
    dbGetAppSetting: async (key: string) => {
      const value = appSettings.get(key);
      return value === undefined ? null : { key, value_json: value, updated_at: '' };
    },
    dbCompareAndSwapAppSetting: async ({ key, expectedValueJson, valueJson }: {
      key: string;
      expectedValueJson: string | null;
      valueJson: string;
    }) => {
      if ((appSettings.get(key) ?? null) !== expectedValueJson) {
        return { applied: false };
      }
      appSettings.set(key, valueJson);
      return { applied: true };
    },
    workspaceGetActiveRoot: async () => options.workspaceRoot ?? '/repos/web',
    macroBranchCommitIfDirty: options.macroBranchCommitIfDirty ?? (async () => ({
      branch: '@macro',
      state: 'clean',
      worktree_path: `${options.workspaceRoot ?? '/repos/web'}/.git/macro-metadata-worktree`,
      is_dirty: false,
      has_origin: false,
      has_upstream: false,
      ahead: 0,
      behind: 0,
      conflicted_files: [],
      committed: false,
      commit_hash: null,
      reason: null,
      next_action: null,
      output: null,
      error: null,
    })),
    workspaceArchitectListPlans: options.workspaceArchitectListPlans,
    workspaceArchitectActivatePlanHead: options.workspaceArchitectActivatePlanHead,
    workspaceArchitectActivatePlanChat:
      options.workspaceArchitectActivatePlanChat ?? actualTauriIpc.workspaceArchitectActivatePlanChat,
    fsReadFileWithOptions: async (params: {
      path: string;
      workspacePath?: string | null;
      workspaceScope?: WorkspaceScope;
    }) => {
      options.workspaceScopeCalls?.push({ operation: 'read', workspaceScope: params.workspaceScope });
      options.readPaths?.push(params.path);
      const workspacePath = params.workspacePath ?? '';
      const content = workspaceFilesByWorkspacePath[workspacePath]?.[normalizeMockPath(params.path)];
      if (typeof content !== 'string') {
        throw new Error(`Missing mocked file for ${workspacePath}:${params.path}`);
      }
      return { content };
    },
    fsWriteFile: async (params: {
      path: string;
      content: string;
      workspacePath?: string | null;
      workspaceScope?: WorkspaceScope;
    }) => {
      options.workspaceScopeCalls?.push({ operation: 'write', workspaceScope: params.workspaceScope });
      if (!writeFailureTriggered && options.failWriteOnce?.(params)) {
        writeFailureTriggered = true;
        throw new Error('Injected replica write failure');
      }
      const workspacePath = params.workspacePath ?? '';
      if (!workspaceFilesByWorkspacePath[workspacePath]) {
        workspaceFilesByWorkspacePath[workspacePath] = {};
      }
      const normalizedPath = normalizeMockPath(params.path);
      const created = !(normalizedPath in workspaceFilesByWorkspacePath[workspacePath]);
      workspaceFilesByWorkspacePath[workspacePath][normalizedPath] = params.content;
      return {
        path: normalizedPath,
        bytes_written: params.content.length,
        created,
        skipped: false,
      };
    },
    fsListDir: async (params: {
      path: string;
      workspacePath?: string | null;
      workspaceScope?: WorkspaceScope;
    }) => {
      options.workspaceScopeCalls?.push({ operation: 'list', workspaceScope: params.workspaceScope });
      const workspacePath = params.workspacePath ?? '';
      return listWorkspaceDir(workspacePath, params.path);
    },
    fsExists: async (path: string, params?: { workspacePath?: string | null }) => {
      const workspacePath = params?.workspacePath ?? '';
      return typeof workspaceFilesByWorkspacePath[workspacePath]?.[normalizeMockPath(path)] === 'string' ||
        listWorkspaceDir(workspacePath, path).length > 0;
    },
    fsDelete: async (params: {
      path: string;
      recursive?: boolean;
      workspacePath?: string | null;
      workspaceScope?: WorkspaceScope;
    }) => {
      options.workspaceScopeCalls?.push({ operation: 'delete', workspaceScope: params.workspaceScope });
      if (options.failDelete?.(params.path)) throw new Error('Injected deletion denied');
      const workspacePath = params.workspacePath ?? '';
      const workspaceFiles = workspaceFilesByWorkspacePath[workspacePath] ?? {};
      const normalizedPath = normalizeMockPath(params.path);
      if (params.recursive) {
        Object.keys(workspaceFiles).forEach((rawPath) => {
          const candidatePath = normalizeMockPath(rawPath);
          if (candidatePath === normalizedPath || candidatePath.startsWith(`${normalizedPath}/`)) {
            delete workspaceFiles[candidatePath];
          }
        });
        return;
      }
      delete workspaceFiles[normalizedPath];
    },
  });
  mock.module('./tauriIpc', tauriModule);
  mock.module('./tauriIpc.ts', tauriModule);

  if (options.registrySnapshot) {
    const snapshot = options.registrySnapshot;
    const validProjectRegistryModule = () => ({
      isSyntheticProjectId: (value?: string | null) => Boolean(value && value.startsWith('session-project-')),
      loadValidProjectRegistrySnapshot: async () => snapshot,
      normalizeProjectRegistryPath: (value?: string | null) =>
        value ? value.trim().replace(/\\/g, '/').replace(/\/+$/, '') || null : null,
    });
    mock.module('./validProjectRegistry', validProjectRegistryModule);
    mock.module('./validProjectRegistry.ts', validProjectRegistryModule);
  }
};

const loadArchitectPlanService = async (options?: LoadArchitectPlanServiceOptions) => {
  registerArchitectPlanMocks(options);
  importCounter += 1;
  const service = await import(`./architectPlanService.ts?local-test=${importCounter}`);
  service.clearArchitectPlanFrontendCaches();
  return service;
};

const seedLegacyPlan = (storage: LocalStorageMock, plan: ArchitectPlanRecord) => {
  const summary: ArchitectPlanSummary = {
    id: plan.id,
    slug: plan.slug,
    title: plan.title,
    label: plan.label,
    description: plan.description,
    status: plan.status,
    targetBranch: plan.targetBranch,
    conversationId: plan.conversationId,
    projectId: plan.projectId,
    projectIds: plan.projectIds,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    nodeCount: plan.nodes.length,
  };

  storage.setItem(
    `macro_architect_plan_index:${branchName}`,
    JSON.stringify({
      version: 2,
      activePlanId: plan.id,
      plans: [summary],
      reservedPlanSlugs: [plan.slug],
    })
  );
  storage.setItem(
    `macro_architect_plan:${branchName}:${plan.id}`,
    JSON.stringify(plan)
  );
};

describe('architectPlanService', () => {
  let storage: LocalStorageMock;
  let service: Awaited<ReturnType<typeof loadArchitectPlanService>>;

  beforeEach(async () => {
    registerAppStateGetter(() => ({ standaloneProjects: [], projectGroups: [] }));
    storage = createLocalStorageMock();
    (globalThis as { window?: unknown }).window = {
      addEventListener: () => undefined,
      localStorage: storage,
      removeEventListener: () => undefined,
    };
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    const preferences = await import('./preferences');
    await preferences.savePreferences({
      [preferences.PREF_KEYS.ARCHITECT_GIT_BASE_BRANCH]: 'develop',
      [preferences.PREF_KEYS.ARCHITECT_GIT_MAIN_BRANCH]: 'main',
    });
    service = await loadArchitectPlanService();
  });

  afterEach(() => {
    registerAppStateGetter(() => ({ standaloneProjects: [], projectGroups: [] }));
    mock.restore();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  it('roundtrips AgSDL source and annexes, preserves them across plan edits, and rejects stale writes', async () => {
    const plan = await service.createArchitectPlan({ branchName, title: 'AgSDL test' });
    const agsdl = { source: '{ "opaque":900719925474099312345, "title":"Édition" }', annexes: { library: '{ "external": true }' } };
    await service.updateArchitectPlan({ branchName, planId: plan.id, agsdl, expectedAgsdlRevision: 0 });
    await service.updateArchitectPlan({ branchName, planId: plan.id, description: 'Updated plan' });
    expect((await service.getArchitectPlan(branchName, plan.id))?.agsdl).toEqual({ ...agsdl, revision: 1 });
    await expect(service.updateArchitectPlan({ branchName, planId: plan.id, agsdl: { ...agsdl, source: '{}' }, expectedAgsdlRevision: 0 })).rejects.toThrow('changed');
    const outcomes = await Promise.allSettled([
      service.updateArchitectPlan({ branchName, planId: plan.id, agsdl, expectedAgsdlRevision: 1 }),
      service.updateArchitectPlan({ branchName, planId: plan.id, agsdl, expectedAgsdlRevision: 1 }),
    ]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await service.getArchitectPlan(branchName, plan.id))?.agsdl?.revision).toBe(2);
    await service.updateArchitectPlan({ branchName, planId: plan.id, status: 'validated' });
    await expect(service.updateArchitectPlan({ branchName, planId: plan.id, agsdl, expectedAgsdlRevision: 2 })).rejects.toThrow('draft');
  });

  it('discovers a historical plan from its files without repairing legacy metadata', async () => {
    const workspaceRoot = '/repos/synthetic';
    const plan = await service.createArchitectPlan({
      branchName, planId: 'historical-plan', title: 'Historical plan',
      agsdl: createEmptyBlueprintDocument('Historical plan'),
    });
    const workspaceFiles = { [getPlanJsonPath(branchName, plan.id)]: JSON.stringify(plan) };
    const workspaceScopeCalls: NonNullable<LoadArchitectPlanServiceOptions['workspaceScopeCalls']> = [];
    const runtimeList = mock(async () => { throw new Error('legacy runtime list can repair metadata'); });
    service = await loadArchitectPlanService({
      tauriAvailable: true, workspaceRoot,
      filesByWorkspacePath: { [workspaceRoot]: workspaceFiles },
      workspaceScopeCalls, workspaceArchitectListPlans: runtimeList,
    });

    const list = await service.listArchitectPlans(branchName, false, false, { existingOnly: true });
    expect(list.plans.map(({ id, hasAgsdl }: ArchitectPlanSummary) => ({ id, hasAgsdl })))
      .toEqual([{ id: plan.id, hasAgsdl: true }]);
    expect((await service.readArchitectPlanSnapshot(branchName, plan.id))?.agsdl).toEqual(plan.agsdl);
    expect(runtimeList).not.toHaveBeenCalled();
    expect(workspaceScopeCalls.length).toBeGreaterThan(0);
    expect(workspaceScopeCalls.every(({ operation, workspaceScope }) =>
      (operation === 'read' || operation === 'list') && workspaceScope === 'metadata_existing'
    )).toBe(true);
    expect(Object.keys(workspaceFiles)).toEqual([getPlanJsonPath(branchName, plan.id)]);
  });

  it('allows main as the target branch in mainline mode', async () => {
    const preferences = await import('./preferences');
    await preferences.savePreferences({
      [preferences.PREF_KEYS.ARCHITECT_GIT_BASE_BRANCH]: 'main',
      [preferences.PREF_KEYS.ARCHITECT_GIT_MAIN_BRANCH]: 'main',
    });

    expect(service.resolveTargetBranch('main')).toBe('main');
    expect(service.resolveTargetBranch('feature/foo')).toBe('feature/foo');
    expect(service.resolveTargetBranch('hotfix/foo')).toBe('hotfix/foo');
  });

  it('keeps legacy develop target branches readable in mainline mode', async () => {
    const preferences = await import('./preferences');
    await preferences.savePreferences({
      [preferences.PREF_KEYS.ARCHITECT_GIT_BASE_BRANCH]: 'main',
      [preferences.PREF_KEYS.ARCHITECT_GIT_MAIN_BRANCH]: 'main',
    });

    expect(service.resolveTargetBranch('develop')).toBe('develop');
  });

  it('rejects release and bugfix target branches in mainline mode', async () => {
    const preferences = await import('./preferences');
    await preferences.savePreferences({
      [preferences.PREF_KEYS.ARCHITECT_GIT_BASE_BRANCH]: 'main',
      [preferences.PREF_KEYS.ARCHITECT_GIT_MAIN_BRANCH]: 'main',
    });

    expect(() => service.resolveTargetBranch('release/foo')).toThrow(
      'Mainline workflow uses "main" as the development branch and only allows feature/* or hotfix/* work branches.'
    );
    expect(() => service.resolveTargetBranch('bugfix/foo')).toThrow(
      'Mainline workflow uses "main" as the development branch and only allows feature/* or hotfix/* work branches.'
    );
  });

  it('keeps typed Git workflow target branches available for develop-based projects', async () => {
    const preferences = await import('./preferences');
    await preferences.savePreferences({
      [preferences.PREF_KEYS.ARCHITECT_GIT_BASE_BRANCH]: 'develop',
      [preferences.PREF_KEYS.ARCHITECT_GIT_MAIN_BRANCH]: 'main',
    });

    expect(service.resolveTargetBranch('release/foo')).toBe('release/foo');
    expect(service.resolveTargetBranch('hotfix/foo')).toBe('hotfix/foo');
    expect(service.resolveTargetBranch('bugfix/foo')).toBe('bugfix/foo');
  });

  it('creates canonical plans without requiring a title and allows duplicate labels', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000000',
    });

    expect(created.id).toBe('1710000000000');
    expect(created.slug).toBe('1710000000000');
    expect(created.title).toBe('1710000000000');
    expect(created.label).toBeUndefined();

    const firstLabeled = await service.createArchitectPlan({
      branchName,
      planId: '1710000000001',
      title: 'Checkout refresh',
    });
    const secondLabeled = await service.createArchitectPlan({
      branchName,
      planId: '1710000000002',
      label: 'Checkout refresh',
    });

    expect(firstLabeled.title).toBe('1710000000001');
    expect(firstLabeled.slug).toBe('checkout-refresh');
    expect(firstLabeled.label).toBe('Checkout refresh');
    expect(secondLabeled.title).toBe('1710000000002');
    expect(secondLabeled.slug).toBe('checkout-refresh-2');
    expect(secondLabeled.label).toBe('Checkout refresh');

    const listed = await service.listArchitectPlans(branchName, true, true);
    expect(listed.plans.map((plan: ArchitectPlanSummary) => plan.id)).toEqual([
      '1710000000000',
      '1710000000001',
      '1710000000002',
    ]);
  });

  it('reserves distinct ids and slugs for concurrent plan creations', async () => {
    const [first, second] = await Promise.all([
      service.createArchitectPlan({ branchName, title: 'Concurrent plan' }),
      service.createArchitectPlan({ branchName, title: 'Concurrent plan' }),
    ]);

    expect(first.id).not.toBe(second.id);
    expect(first.slug).toBe('concurrent-plan');
    expect(second.slug).toBe('concurrent-plan-2');

    const listed = await service.listArchitectPlans(branchName, true, true);
    expect(listed.plans.map((plan: ArchitectPlanSummary) => plan.id).sort()).toEqual(
      [first.id, second.id].sort()
    );
  });

  it('rejects one of two concurrent creations with the same explicit id', async () => {
    const results = await Promise.allSettled([
      service.createArchitectPlan({ branchName, planId: 'explicit-collision', title: 'First' }),
      service.createArchitectPlan({ branchName, planId: 'explicit-collision', title: 'Second' }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({
        message: 'A plan with id "explicit-collision" already exists. Choose a different identifier.',
      }),
    });

    const listed = await service.listArchitectPlans(branchName, true, true);
    expect(
      listed.plans.filter((plan: ArchitectPlanSummary) => plan.id === 'explicit-collision')
    ).toHaveLength(1);
  });

  it('persists a plan icon in the record and catalog, preserves it on edits and resets it', async () => {
    const created = await service.createArchitectPlan({ branchName, planId: 'custom-icon-plan', title: 'Synthetic plan' });
    await service.updateArchitectPlan({ branchName, planId: created.id, icon: 'shield' });
    expect((await service.getArchitectPlan(branchName, created.id))?.icon).toBe('shield');
    expect((await service.listArchitectPlans(branchName, true, true)).plans.find((plan: ArchitectPlanSummary) => plan.id === created.id)?.icon).toBe('shield');
    await service.updateArchitectPlan({ branchName, planId: created.id, description: 'Updated description' });
    expect((await service.getArchitectPlan(branchName, created.id))?.icon).toBe('shield');
    await service.updateArchitectPlan({ branchName, planId: created.id, icon: null });
    expect((await service.getArchitectPlan(branchName, created.id))?.icon).toBeUndefined();
    expect((await service.listArchitectPlans(branchName, true, true)).plans.find((plan: ArchitectPlanSummary) => plan.id === created.id)?.icon).toBeUndefined();
  });

  it('treats title updates as label updates for canonical plans', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000010',
      title: 'Initial label',
    });

    const updated = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      title: 'Renamed label',
    });

    expect(updated.id).toBe('1710000000010');
    expect(updated.slug).toBe('initial-label');
    expect(updated.title).toBe('1710000000010');
    expect(updated.label).toBe('Renamed label');

    const cleared = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      label: '',
    });

    expect(cleared.title).toBe('1710000000010');
    expect(cleared.slug).toBe('initial-label');
    expect(cleared.label).toBeUndefined();
  });

  it('allows renaming a draft plan slug before lock and releases the previous draft slug', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000012',
      title: 'Checkout refresh',
    });

    expect(created.slug).toBe('checkout-refresh');

    const renamed = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      slug: 'checkout-rework',
    });

    expect(renamed.slug).toBe('checkout-rework');

    const reused = await service.createArchitectPlan({
      branchName,
      planId: '1710000000013',
      slug: 'checkout-refresh',
    });

    expect(reused.slug).toBe('checkout-refresh');
  });

  it('refuses to rename a plan slug after the plan is locked', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000014',
      slug: 'checkout-refresh',
    });

    await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      status: 'validated',
    });

    await expect(
      service.updateArchitectPlan({
        branchName,
        planId: created.id,
        slug: 'checkout-rework',
      })
    ).rejects.toThrow('Plan slug is immutable and cannot be changed after creation.');
  });

  it('allows safe metadata but rejects scope changes after draft status', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000015',
      slug: 'checkout-refresh',
      projectIds: ['web'],
    });

    await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      status: 'validated',
    });

    const relabeled = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      label: 'Release checkout',
      description: 'Ready for implementation',
    });

    expect(relabeled.label).toBe('Release checkout');
    expect(relabeled.description).toBe('Ready for implementation');

    await expect(
      service.updateArchitectPlan({
        branchName,
        planId: created.id,
        projectIds: ['web', 'api'],
      })
    ).rejects.toThrow('Plan scope and Git workflow metadata are immutable after draft status.');
  });

  it('exposes delete only after a plan has been archived', () => {
    expect(service.getArchitectPlanCrudCapabilities({ status: 'draft' }).canDelete).toBe(false);
    expect(service.getArchitectPlanCrudCapabilities({ status: 'validated' }).canDelete).toBe(false);
    expect(service.getArchitectPlanCrudCapabilities({ status: 'in_progress' }).canDelete).toBe(false);
    expect(service.getArchitectPlanCrudCapabilities({ status: 'completed' }).canDelete).toBe(false);
    expect(service.getArchitectPlanCrudCapabilities({ status: 'archived' }).canDelete).toBe(true);
  });

  it('allows archiving and hard deleting canonical draft plans still named new plan', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000011',
      label: 'new plan',
    });

    const archived = await service.archiveArchitectPlan(branchName, created.id);
    expect(archived.status).toBe('archived');

    await expect(
      service.deleteArchitectPlan({
        branchName,
        planId: created.id,
        hardDelete: true,
      })
    ).resolves.toBeUndefined();

    const reloaded = await service.getArchitectPlan(branchName, created.id);
    expect(reloaded).toBeNull();
  });

  it('releases a draft plan slug after hard delete', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000011-delete-draft',
      slug: 'scratch-plan',
    });

    await service.deleteArchitectPlan({
      branchName,
      planId: created.id,
      hardDelete: true,
    });

    const recreated = await service.createArchitectPlan({
      branchName,
      planId: '1710000000011-delete-draft-recreated',
      slug: 'scratch-plan',
    });

    expect(recreated.slug).toBe('scratch-plan');
  });

  it('archives and restores non-draft canonical plans still named new plan', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000011-validated',
      label: 'new plan',
    });

    await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      status: 'validated',
    });

    const archived = await service.archiveArchitectPlan(branchName, created.id);
    expect(archived.status).toBe('archived');
    expect(archived.archivedFromStatus).toBe('validated');
    expect(archived.archivedAt).toBeTruthy();

    const restored = await service.restoreArchitectPlan(branchName, created.id);
    expect(restored.status).toBe('validated');
    expect(restored.archivedAt).toBeUndefined();
    expect(restored.archivedFromStatus).toBeUndefined();
  });

  it('mutates a historical AgSDL blueprint through Git and direct metadata ports', async () => {
    const projectIds = ['web', 'docs'];
    registerAppStateGetter(() => ({
      standaloneProjects: [
        { id: 'web', path: '/repos/web', gitSetupState: 'ready', directEdit: false, isReadOnly: false },
        { id: 'docs', path: '/repos/docs', gitSetupState: 'not_git', directEdit: true, isReadOnly: false },
      ],
      projectGroups: [],
    }));
    const workspacePathByProjectId = new Map(projectIds.map(id => [id, `/repos/${id}`]));
    const filesByWorkspacePath: Record<string, Record<string, string>> = { '/repos/web': {}, '/repos/docs': {} };
    const appSettings = new Map<string, string>();
    const workspaceScopeCalls: NonNullable<LoadArchitectPlanServiceOptions['workspaceScopeCalls']> = [];
    const onDevelopmentGitCall = mock((command: string): never => {
      throw new Error(`Unexpected development Git command: ${command}`);
    });
    const macroBranchCommitIfDirty = mock(async (_args?: Parameters<typeof actualTauriIpc.macroBranchCommitIfDirty>[0]) => ({
      branch: '@macro',
      state: 'clean' as const,
      worktree_path: '/repos/web/.git/macro-metadata-worktree',
      is_dirty: false, has_origin: false, has_upstream: false, ahead: 0, behind: 0,
      conflicted_files: [], committed: true, commit_hash: null, reason: null, next_action: null, output: '', error: null,
    }));
    service = await loadArchitectPlanService({
      tauriAvailable: true, appSettings, filesByWorkspacePath, workspaceScopeCalls,
      onDevelopmentGitCall, macroBranchCommitIfDirty,
      registrySnapshot: {
        selectedGroupId: null, selectedProjectId: 'web', scopedProjectIds: projectIds,
        actionableProjectIds: projectIds, actionableProjectIdSet: new Set(projectIds),
        readOnlyProjectIds: [], readOnlyProjectIdSet: new Set(),
        validProjectIds: projectIds, validProjectIdSet: new Set(projectIds),
        repoPathByProjectId: new Map([['web', '/repos/web']]), workspacePathByProjectId,
        gitFlowSettingsByProjectId: new Map(),
        executionModeByProjectId: new Map([['web', 'git'], ['docs', 'direct']]),
        hasRegisteredProjects: true,
      },
    });
    const planId = 'old-blueprint';
    const target = { branchName, planId };
    const agsdl = { ...createEmptyBlueprintDocument('Legacy blueprint'), annexes: { example: '{ "preserved": true }' } };
    await service.createArchitectPlan({
      ...target, projectIds, agsdl, status: 'in_progress', conversationId: 'blueprint-chat', setActive: true,
    });
    const transcript = [{
      id: 'message-1', role: 'user' as const, content: 'Keep this blueprint.',
      createdAt: '2026-04-14T12:05:00.000Z',
    }];
    await service.saveArchitectPlanChatMessages(branchName, planId, transcript);
    const plan = (await service.getArchitectPlan(branchName, planId))!;
    const lifecycle = { ...target, expectedRevision: plan.revision! };
    macroBranchCommitIfDirty.mockClear();
    workspaceScopeCalls.length = 0;

    await expect(service.mutateAgsdlPlanLifecycle({ ...lifecycle, planId: ' OLD-BLUEPRINT ', operation: 'archive' })).rejects.toThrow('identity');
    await expect(service.mutateAgsdlPlanLifecycle({ ...lifecycle, planId: '..', operation: 'delete' })).rejects.toThrow('identity');
    await expect(service.mutateAgsdlPlanLifecycle({ ...lifecycle, operation: 'delete' })).rejects.toThrow('in_progress');
    const results = await Promise.allSettled([
      service.mutateAgsdlPlanLifecycle({ ...lifecycle, operation: 'archive' }),
      service.mutateAgsdlPlanLifecycle({ ...lifecycle, operation: 'archive' }),
    ]);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('changed') }) });
    const archived = (await service.getArchitectPlan(branchName, planId))!;
    expect(archived).toMatchObject({ status: 'archived', archivedFromStatus: 'in_progress' });
    expect((await service.listArchitectPlans(branchName)).activePlanId).toBeNull();

    await service.mutateAgsdlPlanLifecycle({ ...target, expectedRevision: archived.revision!, operation: 'restore' });
    await expect(service.mutateAgsdlPlanLifecycle({ ...target, expectedRevision: archived.revision!, operation: 'delete' })).rejects.toThrow('changed');
    const restored = (await service.getArchitectPlan(branchName, planId))!;
    expect(restored).toMatchObject({ status: 'in_progress', conversationId: plan.conversationId, agsdl: plan.agsdl });
    expect(restored.archivedAt).toBeUndefined();
    expect(await service.getArchitectPlanChatMessages(branchName, planId)).toEqual(transcript);
    await service.mutateAgsdlPlanLifecycle({ ...target, expectedRevision: restored.revision!, operation: 'archive' });
    await service.mutateAgsdlPlanLifecycle({ ...target, expectedRevision: restored.revision! + 1, operation: 'delete' });

    expect(await service.getArchitectPlan(branchName, planId)).toBeNull();
    for (const files of Object.values(filesByWorkspacePath)) {
      expect(Object.keys(files).some(path => path.startsWith(`branches/${branchName}/plans/${planId}/`))).toBe(false);
    }
    expect(workspaceScopeCalls).toContainEqual({ operation: 'delete', workspaceScope: 'metadata' });
    expect(workspaceScopeCalls).toContainEqual({ operation: 'delete', workspaceScope: 'direct' });
    expect(macroBranchCommitIfDirty.mock.calls.map(([args]) => args?.workspacePath)).toEqual(
      ['/repos/web', '/repos/web', '/repos/web', '/repos/web'],
    );
    expect(onDevelopmentGitCall).not.toHaveBeenCalled();
  });

  it.each([
    ['archive', 'commit'],
    ['delete', 'commit'],
    ['delete', 'write'],
  ] as const)('recovers a two-repository %s after a %s failure', async (operation, failure) => {
    const projectIds = ['web', 'api'];
    const paths = projectIds.map(id => `/repos/${id}`);
    registerAppStateGetter(() => ({
      standaloneProjects: projectIds.map(id => ({
        id, path: `/repos/${id}`, gitSetupState: 'ready', directEdit: false, isReadOnly: false,
      })),
      projectGroups: [],
    }));
    const workspacePathByProjectId = new Map(projectIds.map(id => [id, `/repos/${id}`]));
    const filesByWorkspacePath = Object.fromEntries(paths.map(path => [path, { 'README.md': 'User file' }]));
    const appSettings = new Map<string, string>();
    const workspaceScopeCalls: NonNullable<LoadArchitectPlanServiceOptions['workspaceScopeCalls']> = [];
    const snapshots = new Map<string, string>();
    const commits: string[] = [];
    let failing = false;
    let errorPath: string | undefined;
    let indexWrites = 0;
    const macroBranchCommitIfDirty = mock(async ({ workspacePath }: Parameters<typeof actualTauriIpc.macroBranchCommitIfDirty>[0] = {}) => {
      const path = workspacePath!;
      const snapshot = JSON.stringify(filesByWorkspacePath[path]);
      const dirty = snapshots.get(path) !== snapshot;
      const error = failing && failure === 'commit' && commits.length === 1 ? 'Metadata commit rejected' : null;
      if (error) errorPath = path;
      const committed = dirty && error === null;
      if (committed) {
        commits.push(path);
        snapshots.set(path, snapshot);
      }
      return {
        branch: '@macro', state: error ? 'failed' as const : 'clean' as const,
        worktree_path: `${path}/.git/macro-metadata-worktree`, is_dirty: dirty && !committed,
        has_origin: false, has_upstream: false, ahead: 0, behind: 0, conflicted_files: [],
        committed, commit_hash: null, reason: null, next_action: null, output: null, error,
      };
    });
    const options: LoadArchitectPlanServiceOptions = {
      tauriAvailable: true, appSettings, filesByWorkspacePath, workspaceScopeCalls, macroBranchCommitIfDirty,
      failWriteOnce: ({ path }) =>
        failing && failure === 'write' && path.endsWith('/plans/index.json') && ++indexWrites === 2,
      registrySnapshot: {
        selectedGroupId: null, selectedProjectId: 'web', scopedProjectIds: projectIds,
        actionableProjectIds: projectIds, actionableProjectIdSet: new Set(projectIds),
        readOnlyProjectIds: [], readOnlyProjectIdSet: new Set(),
        validProjectIds: projectIds, validProjectIdSet: new Set(projectIds),
        repoPathByProjectId: workspacePathByProjectId, workspacePathByProjectId,
        gitFlowSettingsByProjectId: new Map(),
        executionModeByProjectId: new Map(projectIds.map(id => [id, 'git'])),
        hasRegisteredProjects: true,
      },
    };
    service = await loadArchitectPlanService(options);
    const planId = 'checkpoint-retry';
    const plan = await service.createArchitectPlan({
      branchName, planId, projectIds, agsdl: createEmptyBlueprintDocument('Checkpoint retry'),
      status: operation === 'delete' ? 'archived' : 'validated',
    });
    commits.length = 0;
    macroBranchCommitIfDirty.mockClear();
    failing = true;
    const input = { branchName, planId, expectedRevision: plan.revision!, operation };
    const error = failure === 'commit' ? 'Metadata commit rejected' : 'Injected replica write failure';
    await expect(service.mutateAgsdlPlanLifecycle(input)).rejects.toThrow(error);
    const journalKey = 'pendingArchitectPlanReplicaMutations:v1';
    expect(JSON.parse(appSettings.get(journalKey) ?? '[]')).toEqual([expect.objectContaining({
      planId, operation, phase: failure === 'commit' ? 'committing' : 'applying', lastError: error,
    })]);
    expect(commits).toHaveLength(failure === 'commit' ? 1 : 0);
    if (failure === 'commit') expect(errorPath).not.toBe(commits[0]);
    if (operation === 'delete') {
      for (const files of Object.values(filesByWorkspacePath)) {
        expect(Object.keys(files).some(path => path.startsWith(`branches/${branchName}/plans/${planId}/`))).toBe(false);
      }
    }

    failing = false;
    workspaceScopeCalls.length = 0;
    service = await loadArchitectPlanService(options);
    const recovered = await service.getArchitectPlan(branchName, planId);
    if (operation === 'delete') expect(recovered).toBeNull();
    else expect(recovered).toMatchObject({ status: 'archived', revision: plan.revision! + 1 });
    expect(JSON.parse(appSettings.get(journalKey) ?? '[]')).toEqual([]);
    expect([...commits].sort()).toEqual([...paths].sort());
    const effects = workspaceScopeCalls.filter(({ operation }) => operation === 'write' || operation === 'delete');
    expect(effects).toHaveLength(failure === 'write' ? 1 : 0);
    expect(effects.every(({ operation }) => operation === 'write')).toBe(true);
    expect(Object.values(filesByWorkspacePath).map(files => files['README.md'])).toEqual(['User file', 'User file']);
  });

  it('allows archiving and hard deleting a renamed canonical plan', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000011-renamed',
      label: 'new plan',
    });

    const renamed = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      label: 'Architecture scratchpad',
    });

    expect(renamed.label).toBe('Architecture scratchpad');

    const archived = await service.archiveArchitectPlan(branchName, created.id);
    expect(archived.status).toBe('archived');

    await expect(
      service.deleteArchitectPlan({
        branchName,
        planId: created.id,
        hardDelete: true,
      })
    ).resolves.toBeUndefined();

    const reloaded = await service.getArchitectPlan(branchName, created.id);
    expect(reloaded).toBeNull();
  });

  it('allows explicitly expanding expected project ids on update', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000012',
      projectIds: ['web'],
    });

    const updated = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      projectIds: ['web', 'api'],
      expectedProjectIds: ['web', 'api'],
    });

    expect(updated.projectIds).toEqual(['web', 'api']);
    expect(updated.expectedProjectIds).toEqual(['web', 'api']);

    const reloaded = await service.getArchitectPlan(branchName, created.id);
    expect(reloaded?.projectIds).toEqual(['web', 'api']);
    expect(reloaded?.expectedProjectIds).toEqual(['web', 'api']);
  });

  it('snapshots the mode of a project added to an empty draft plan', async () => {
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/web': {},
      '/repos/docs': {},
    };
    const baseSnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'web',
      scopedProjectIds: ['web', 'docs'],
      actionableProjectIds: ['web', 'docs'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['web', 'docs']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['web', 'docs'],
      validProjectIdSet: new Set(['web', 'docs']),
      repoPathByProjectId: new Map([['web', '/repos/web']]),
      workspacePathByProjectId: new Map([
        ['web', '/repos/web'],
        ['docs', '/repos/docs'],
      ]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([
        ['web', 'git'],
        ['docs', 'direct'],
      ]),
      hasRegisteredProjects: true,
    };
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      registrySnapshot: baseSnapshot,
      filesByWorkspacePath,
    });
    const created = await service.createArchitectPlan({
      branchName,
      planId: 'expanded-direct-plan',
      projectIds: ['web'],
    });

    const updated = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      projectIds: ['web', 'docs'],
      expectedProjectIds: ['web', 'docs'],
    });
    expect(updated.executionModesByProjectId).toEqual({ web: 'git', docs: 'direct' });

    const gitSnapshot: ValidProjectRegistrySnapshot = {
      ...baseSnapshot,
      repoPathByProjectId: new Map([
        ['web', '/repos/web'],
        ['docs', '/repos/docs'],
      ]),
      executionModeByProjectId: new Map([
        ['web', 'git'],
        ['docs', 'git'],
      ]),
    };
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      registrySnapshot: gitSnapshot,
      filesByWorkspacePath,
    });

    const reloaded = await service.getArchitectPlan(branchName, created.id);
    expect(reloaded?.executionModesByProjectId).toEqual({ web: 'git', docs: 'direct' });
  });

  it('persists read-only context project ids separately from actionable project ids', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000013',
      projectIds: ['web'],
      contextProjectIds: ['docs'],
    });

    expect(created.projectIds).toEqual(['web']);
    expect(created.contextProjectIds).toEqual(['docs']);
    expect(created.expectedProjectIds).toEqual(['web', 'docs']);

    const updated = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      projectIds: ['web', 'api'],
      expectedProjectIds: ['web', 'api'],
      contextProjectIds: ['docs', 'storybook'],
    });

    expect(updated.projectIds).toEqual(['web', 'api']);
    expect(updated.expectedProjectIds).toEqual(['web', 'api', 'docs', 'storybook']);
    expect(updated.contextProjectIds).toEqual(['docs', 'storybook']);

    const reloaded = await service.getArchitectPlan(branchName, created.id);
    expect(reloaded?.projectIds).toEqual(['web', 'api']);
    expect(reloaded?.expectedProjectIds).toEqual(['web', 'api', 'docs', 'storybook']);
    expect(reloaded?.contextProjectIds).toEqual(['docs', 'storybook']);

    const listed = await service.listArchitectPlans(branchName, true, true);
    expect(listed.plans.find((plan: ArchitectPlanSummary) => plan.id === created.id)?.contextProjectIds).toEqual([
      'docs',
      'storybook',
    ]);
  });

  it('normalizes typed Git workflow metadata with project-specific branch settings', async () => {
    const deps = {
      tauri: {
        ...actualTauriIpc,
        isTauriAvailable: () => false,
      } as any,
      getAppState: async () => ({
        projectGroups: [
          {
            id: 'workspace',
            name: 'Workspace',
            projects: [
              {
                id: 'mobile',
                name: 'Mobile',
                path: '/repos/mobile',
                gitFlowSettings: {
                  baseBranch: 'dev',
                  mainBranch: 'stable',
                  releaseBranchTemplate: 'ship/v{releaseSlug}',
                },
              },
            ],
          },
        ],
      }) as any,
    };

    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000015',
      slug: 'release-2-0-0',
      planKind: 'release',
      projectIds: ['mobile'],
      gitFlowPlan: {
        version: 1,
        planKind: 'release',
        slug: '2.0.0',
        projects: {
          mobile: {
            projectId: 'mobile',
            sourceBranch: '',
            integrationBranch: '',
            targetBranch: '',
            proposedVersion: '2.0.0',
          },
        },
      },
    }, deps);

    expect(created.planKind).toBe('release');
    expect(created.targetBranchesByProjectId?.mobile).toBe('stable');
    expect(created.gitFlowPlan?.projects.mobile).toMatchObject({
      sourceBranch: 'dev',
      integrationBranch: 'ship/v2.0.0',
      targetBranch: 'stable',
      backmergeBranch: 'dev',
      proposedVersion: '2.0.0',
    });
  });

  it('uses project development branches as effective feature plan targets even when storage branch is main', async () => {
    const preferences = await import('./preferences');
    await preferences.savePreferences({
      [preferences.PREF_KEYS.ARCHITECT_GIT_BASE_BRANCH]: 'main',
      [preferences.PREF_KEYS.ARCHITECT_GIT_MAIN_BRANCH]: 'main',
    });

    const created = await service.createArchitectPlan({
      branchName: 'main',
      planId: '1710000000016',
      slug: 'feature-target-repair',
      planKind: 'feature',
      projectIds: ['web'],
    }, {
      tauri: {
        ...actualTauriIpc,
        isTauriAvailable: () => false,
      } as any,
      getAppState: async () => ({
        projectGroups: [
          {
            id: 'workspace',
            name: 'Workspace',
            projects: [
              {
                id: 'web',
                name: 'Web',
                path: '/repos/web',
                gitFlowSettings: {
                  baseBranch: 'develop',
                  mainBranch: 'master',
                  planBranchTemplate: 'plan/{planSlug}',
                  featureBranchTemplate: 'feature/{planSlug}/{featureSlug}',
                  standaloneFeatureBranchTemplate: 'feature/{featureSlug}',
                  releaseBranchTemplate: 'release/v{releaseSlug}',
                  hotfixBranchTemplate: 'hotfix/{hotfixSlug}',
                  bugfixBranchTemplate: 'bugfix/{bugfixSlug}',
                },
              },
            ],
          },
        ],
      }) as any,
    });

    expect(created.targetBranch).toBe('main');
    expect(created.targetBranchesByProjectId).toEqual({ web: 'develop' });
    expect(service.getArchitectPlanEffectiveTargetBranch(created)).toBe('develop');
    expect(service.getArchitectPlanEffectiveTargetBranchesByProjectId(
      {
        ...created,
        targetBranchesByProjectId: { web: 'master' },
      },
      {
        getProjectGitFlowSettings: () => ({
          baseBranch: 'develop',
          mainBranch: 'master',
        }),
      }
    )).toEqual({ web: 'develop' });
    expect(service.getArchitectPlanEffectiveTargetBranchesByProjectId(
      {
        ...created,
        planKind: 'bugfix',
        targetBranchesByProjectId: { web: 'master' },
      },
      {
        getProjectGitFlowSettings: () => ({
          baseBranch: 'develop',
          mainBranch: 'master',
        }),
      }
    )).toEqual({ web: 'develop' });
    expect(service.getArchitectPlanEffectiveTargetBranchesByProjectId(
      {
        ...created,
        planKind: 'release',
        targetBranchesByProjectId: { web: 'master' },
      },
      {
        getProjectGitFlowSettings: () => ({
          baseBranch: 'develop',
          mainBranch: 'master',
        }),
      }
    )).toEqual({ web: 'master' });
  });

  it('hydrates legacy expected-only scope without letting stale expected ids expand modern plans', async () => {
    const legacyExpectedOnlyPlan: ArchitectPlanRecord = {
      id: 'legacy-expected-only',
      slug: 'legacy-expected-only',
      title: 'Legacy expected only',
      description: 'Old plan with no projectIds field.',
      status: 'draft',
      targetBranch: branchName,
      contextProjectIds: ['docs'],
      expectedProjectIds: ['web', 'docs'],
      createdAt: '2026-03-19T00:00:00.000Z',
      updatedAt: '2026-03-19T00:00:00.000Z',
      nodes: [],
      predictedBranches: [],
    };
    seedLegacyPlan(storage, legacyExpectedOnlyPlan);

    const storageSnapshot = () => Array.from({ length: storage.length }, (_, index) => storage.key(index)!).sort().map(key => [key, storage.getItem(key)]);
    const beforeRead = storageSnapshot();
    const snapshot = await service.readArchitectPlanSnapshot(branchName, legacyExpectedOnlyPlan.id);
    expect(snapshot?.projectIds).toEqual(['web']);
    expect(storageSnapshot()).toEqual(beforeRead);

    const hydratedLegacy = await service.getArchitectPlan(branchName, legacyExpectedOnlyPlan.id);
    expect(hydratedLegacy?.projectIds).toEqual(['web']);
    expect(hydratedLegacy?.contextProjectIds).toEqual(['docs']);
    expect(hydratedLegacy?.expectedProjectIds).toEqual(['web', 'docs']);

    const staleExpectedPlan: ArchitectPlanRecord = {
      ...legacyExpectedOnlyPlan,
      id: 'stale-expected-modern',
      slug: 'stale-expected-modern',
      title: 'Stale expected modern',
      projectId: 'web',
      projectIds: ['web'],
      expectedProjectIds: ['web', 'docs', 'storybook'],
    };
    seedLegacyPlan(storage, staleExpectedPlan);

    const hydratedModern = await service.getArchitectPlan(branchName, staleExpectedPlan.id);
    expect(hydratedModern?.projectIds).toEqual(['web']);
    expect(hydratedModern?.contextProjectIds).toEqual(['docs']);
    expect(hydratedModern?.expectedProjectIds).toEqual(['web', 'docs']);
  });

  it('preserves legacy title rename behavior and uses stored slugs for branch naming', async () => {
    const legacyPlan: ArchitectPlanRecord = {
      id: 'legacy-plan',
      slug: 'checkout',
      title: 'Checkout',
      description: 'Legacy plan',
      status: 'validated',
      targetBranch: branchName,
      projectId: 'web',
      projectIds: ['web'],
      createdAt: '2026-03-15T00:00:00.000Z',
      updatedAt: '2026-03-15T00:00:00.000Z',
      nodes: [],
      predictedBranches: [],
    };

    seedLegacyPlan(storage, legacyPlan);

    const canonicalPlan = await service.createArchitectPlan({
      branchName,
      planId: '1710000000020',
      title: 'Checkout',
    });

    const loadedLegacyPlan = await service.getArchitectPlan(branchName, legacyPlan.id);
    expect(loadedLegacyPlan).not.toBeNull();
    expect(loadedLegacyPlan?.slug).toBe('checkout');
    expect(loadedLegacyPlan?.title).toBe('Checkout');

    const renamedLegacyPlan = await service.updateArchitectPlan({
      branchName,
      planId: legacyPlan.id,
      title: 'Checkout v2',
    });

    expect(renamedLegacyPlan.slug).toBe('checkout');
    expect(renamedLegacyPlan.title).toBe('Checkout v2');
    expect(service.toPlanIntegrationBranch(renamedLegacyPlan.slug)).toBe('plan/checkout');
    expect(service.toPlanIntegrationBranch(canonicalPlan.slug)).toBe('plan/checkout-2');

    const listed = await service.listArchitectPlans(branchName, true, true);
    expect(listed.plans.find((plan: ArchitectPlanSummary) => plan.id === legacyPlan.id)?.slug).toBe('checkout');
    expect(listed.plans.find((plan: ArchitectPlanSummary) => plan.id === canonicalPlan.id)?.slug).toBe('checkout-2');
  });

  it('returns no aggregated active plan when metadata scopes disagree on the active plan id', async () => {
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: null,
      scopedProjectIds: [],
      actionableProjectIds: ['web', 'api'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['web', 'api']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['web', 'api'],
      validProjectIdSet: new Set(['web', 'api']),
      repoPathByProjectId: new Map([
        ['web', '/repos/web'],
        ['api', '/repos/api'],
      ]),
      workspacePathByProjectId: new Map([
        ['web', '/repos/web'],
        ['api', '/repos/api'],
      ]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([
        ['web', 'git'],
        ['api', 'git'],
      ]),
      hasRegisteredProjects: true,
    };

    const buildSummary = (id: string, projectId: string): ArchitectPlanSummary => ({
      id,
      slug: id,
      title: id,
      label: id,
      description: '',
      status: 'draft',
      targetBranch: branchName,
      projectId,
      projectIds: [projectId],
      createdAt: '2026-03-19T00:00:00.000Z',
      updatedAt: '2026-03-19T00:00:00.000Z',
      nodeCount: 0,
    });

    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/web',
      registrySnapshot,
      filesByWorkspacePath: {
        '/repos/web': {
          'branches/develop/plans/index.json': JSON.stringify({
            version: 3,
            activePlanId: 'plan-a',
            plans: [buildSummary('plan-a', 'web')],
            reservedPlanSlugs: ['plan-a'],
          }),
        },
        '/repos/api': {
          'branches/develop/plans/index.json': JSON.stringify({
            version: 3,
            activePlanId: 'plan-b',
            plans: [buildSummary('plan-b', 'api')],
            reservedPlanSlugs: ['plan-b'],
          }),
        },
      },
    });

    const listed = await service.listArchitectPlans(branchName, true, true);

    expect(listed.activePlanId).toBeNull();
  });

  it('persists and reloads a direct-only plan from the project workspace', async () => {
    registerAppStateGetter(() => ({
      standaloneProjects: [{
        id: 'docs',
        path: '/repos/docs',
        isReadOnly: false,
        gitSetupState: 'ready' as const,
        directEdit: false,
      }],
      projectGroups: [],
    }));
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'docs',
      scopedProjectIds: ['docs'],
      actionableProjectIds: ['docs'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['docs']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['docs'],
      validProjectIdSet: new Set(['docs']),
      repoPathByProjectId: new Map(),
      workspacePathByProjectId: new Map([['docs', '/repos/docs']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['docs', 'direct']]),
      hasRegisteredProjects: true,
    };
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/docs': {},
    };
    const macroBranchCommitIfDirty = mock(async () => ({
      branch: '@macro',
      state: 'clean' as const,
      worktree_path: '/repos/docs/.git/macro-metadata-worktree',
      is_dirty: false,
      has_origin: false,
      has_upstream: false,
      ahead: 0,
      behind: 0,
      conflicted_files: [],
      committed: false,
      commit_hash: null,
      reason: null,
      next_action: null,
      output: '',
      error: null,
    }));

    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot,
      filesByWorkspacePath,
      macroBranchCommitIfDirty,
    });
    await service.createArchitectPlan({
      branchName,
      planId: 'direct-plan',
      status: 'validated',
      projectIds: ['docs'],
      nodes: [{
        id: 'edit-docs',
        title: 'Edit docs',
        description: 'Update the guide',
        type: 'task',
        status: 'pending',
        dependencies: [],
        assignedBranch: '',
        projectId: 'docs',
        projectIds: ['docs'],
        executionModesByProjectId: { docs: 'direct' },
      }],
    });

    expect(filesByWorkspacePath['/repos/docs']['branches/develop/plans/direct-plan/plan.json'])
      .toContain('"docs": "direct"');
    expect(macroBranchCommitIfDirty).not.toHaveBeenCalled();

    await service.updateArchitectPlan({
      branchName, planId: 'direct-plan', setActive: false,
      directCheckpointBinding: { taskId: 'edit-docs', projectId: 'docs', checkpointId: 'owner-0000000000000001' },
    });
    await expect(service.updateArchitectPlan({
      branchName, planId: 'direct-plan', setActive: false,
      directCheckpointBinding: { taskId: 'missing-task', projectId: 'docs', checkpointId: 'owner-0000000000000001' },
    })).rejects.toThrow('does not belong');
    await expect(service.updateArchitectPlan({
      branchName, planId: 'direct-plan', setActive: false,
      directCheckpointBinding: { taskId: 'edit-docs', projectId: 'docs', checkpointId: 'other-0000000000000002' },
    })).rejects.toThrow('already bound');

    storage.clear();
    const reloaded = await service.getArchitectPlan(branchName, 'direct-plan');

    expect(reloaded?.projectIds).toEqual(['docs']);
    expect(reloaded?.nodes[0]?.executionModesByProjectId).toEqual({ docs: 'direct' });
    expect(reloaded?.nodes[0]?.directCheckpointIdsByProjectId).toEqual({ docs: 'owner-0000000000000001' });
    const { deriveImplementTasksFromStrategy } = await import('./implementTaskDerivation');
    const derived = deriveImplementTasksFromStrategy({ planId: reloaded!.id, planSlug: reloaded!.slug,
      nodes: reloaded!.nodes, predictedBranches: reloaded!.predictedBranches });
    expect(derived.tasks[0].execution_targets?.[0].checkpointId).toBe('owner-0000000000000001');


    macroBranchCommitIfDirty.mockClear();
    await service.commitArchitectPlanMetadata({
      branchName,
      planId: 'direct-plan',
      commitMessage: 'chore(metadata): finalize architect plan direct-plan',
    });
    expect(macroBranchCommitIfDirty).not.toHaveBeenCalled();
  });

  it('keeps persisted direct plan metadata in the project after Git is initialized', async () => {
    const appProject: {
      id: string;
      path: string;
      isReadOnly: boolean;
      gitSetupState: 'not_git' | 'ready';
      directEdit: boolean;
    } = {
      id: 'docs',
      path: '/repos/docs',
      isReadOnly: false,
      gitSetupState: 'not_git' as const,
      directEdit: true,
    };
    registerAppStateGetter(() => ({
      standaloneProjects: [appProject],
      projectGroups: [],
    }));
    const baseSnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'docs',
      scopedProjectIds: ['docs'],
      actionableProjectIds: ['docs'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['docs']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['docs'],
      validProjectIdSet: new Set(['docs']),
      repoPathByProjectId: new Map(),
      workspacePathByProjectId: new Map([['docs', '/repos/docs']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['docs', 'direct']]),
      hasRegisteredProjects: true,
    };
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/docs': {},
    };
    const workspaceScopeCalls: Array<{ operation: string; workspaceScope?: WorkspaceScope }> = [];
    const macroBranchCommitIfDirty = mock(async () => ({
      branch: '@macro',
      state: 'clean' as const,
      worktree_path: '/repos/docs/.git/macro-metadata-worktree',
      is_dirty: false,
      has_origin: false,
      has_upstream: false,
      ahead: 0,
      behind: 0,
      conflicted_files: [],
      committed: false,
      commit_hash: null,
      reason: null,
      next_action: null,
      output: '',
      error: null,
    }));
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot: baseSnapshot,
      filesByWorkspacePath,
      workspaceScopeCalls,
      macroBranchCommitIfDirty,
    });
    await service.createArchitectPlan({
      branchName,
      planId: 'transition-plan',
      projectIds: ['docs'],
      nodes: [{
        id: 'edit-docs',
        title: 'Edit docs',
        type: 'task',
        status: 'pending',
        dependencies: [],
        assignedBranch: '',
        projectId: 'docs',
        projectIds: ['docs'],
        executionModesByProjectId: { docs: 'direct' },
      }],
    });

    appProject.gitSetupState = 'ready';
    appProject.directEdit = false;
    const gitSnapshot: ValidProjectRegistrySnapshot = {
      ...baseSnapshot,
      repoPathByProjectId: new Map([['docs', '/repos/docs']]),
      executionModeByProjectId: new Map([['docs', 'git']]),
    };
    storage.clear();
    workspaceScopeCalls.length = 0;
    macroBranchCommitIfDirty.mockClear();
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot: gitSnapshot,
      filesByWorkspacePath,
      workspaceScopeCalls,
      macroBranchCommitIfDirty,
    });

    const reloaded = await service.getArchitectPlan(branchName, 'transition-plan');

    expect(reloaded?.nodes[0]?.executionModesByProjectId).toEqual({ docs: 'direct' });
    expect(workspaceScopeCalls.length).toBeGreaterThan(0);
    expect(workspaceScopeCalls.every((call) => call.workspaceScope === 'direct')).toBe(true);
    expect(macroBranchCommitIfDirty).not.toHaveBeenCalled();

    workspaceScopeCalls.length = 0;
    const activation = await service.getArchitectPlanActivationPayload(
      branchName,
      'transition-plan',
    );
    expect(activation?.plan.nodes[0]?.executionModesByProjectId).toEqual({ docs: 'direct' });
    expect(workspaceScopeCalls.length).toBeGreaterThan(0);
    expect(workspaceScopeCalls.every((call) => call.workspaceScope === 'direct')).toBe(true);
  });

  it('keeps an empty direct plan and transcript discoverable after Git is initialized', async () => {
    const appProject = {
      id: 'docs',
      path: '/repos/docs',
      isReadOnly: false,
      gitSetupState: 'not_git' as 'not_git' | 'ready',
      directEdit: true,
    };
    registerAppStateGetter(() => ({ standaloneProjects: [appProject], projectGroups: [] }));
    const baseSnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'docs',
      scopedProjectIds: ['docs'],
      actionableProjectIds: ['docs'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['docs']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['docs'],
      validProjectIdSet: new Set(['docs']),
      repoPathByProjectId: new Map(),
      workspacePathByProjectId: new Map([['docs', '/repos/docs']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['docs', 'direct']]),
      hasRegisteredProjects: true,
    };
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/docs': {},
    };
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot: baseSnapshot,
      filesByWorkspacePath,
    });
    const created = await service.createArchitectPlan({
      branchName,
      planId: 'empty-direct-transition',
      projectIds: ['docs'],
    });
    await service.saveArchitectPlanChatMessages(branchName, created.id, [{
      id: 'message-1',
      role: 'user',
      content: 'Conserver ce brouillon.',
      createdAt: '2026-08-29T13:00:00.000Z',
    }]);
    expect(created.executionModesByProjectId).toEqual({ docs: 'direct' });

    appProject.gitSetupState = 'ready';
    appProject.directEdit = false;
    const runtimeList = mock(async () => ({ activePlanId: null, plans: [] }));
    const runtimeHead = mock(async () => null);
    const gitSnapshot: ValidProjectRegistrySnapshot = {
      ...baseSnapshot,
      repoPathByProjectId: new Map([['docs', '/repos/docs']]),
      executionModeByProjectId: new Map([['docs', 'git']]),
    };
    storage.clear();
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot: gitSnapshot,
      filesByWorkspacePath,
      workspaceArchitectListPlans: runtimeList as typeof actualTauriIpc.workspaceArchitectListPlans,
      workspaceArchitectActivatePlanHead: runtimeHead as typeof actualTauriIpc.workspaceArchitectActivatePlanHead,
    });

    const listed = await service.listArchitectPlans(branchName, true, true);
    const activation = await service.getArchitectPlanActivationPayload(
      branchName,
      created.id,
    );
    const transcript = await service.getArchitectPlanChatTranscript(branchName, created.id);

    expect(listed.plans.map((plan: ArchitectPlanSummary) => plan.id)).toContain(created.id);
    expect(activation?.plan.executionModesByProjectId).toEqual({ docs: 'direct' });
    expect(transcript?.messages.map((message: { content: string }) => message.content)).toEqual([
      'Conserver ce brouillon.',
    ]);
    expect(runtimeList).not.toHaveBeenCalled();
    expect(runtimeHead).not.toHaveBeenCalled();
  });

  it('does not bypass a null Git runtime activation with legacy plan metadata', async () => {
    const legacyPlan: ArchitectPlanRecord = {
      id: 'runtime-rejected-plan',
      slug: 'runtime-rejected-plan',
      title: 'Runtime rejected plan',
      description: 'Legacy metadata must not bypass the runtime.',
      status: 'draft',
      targetBranch: branchName,
      projectId: 'web',
      projectIds: ['web'],
      createdAt: '2026-08-29T12:00:00.000Z',
      updatedAt: '2026-08-29T12:00:00.000Z',
      nodes: [],
      predictedBranches: [],
    };
    seedLegacyPlan(storage, legacyPlan);
    const runtimeHead = mock(async () => null);
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'web',
      scopedProjectIds: ['web'],
      actionableProjectIds: ['web'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['web']),
      readOnlyProjectIdSet: new Set<string>(),
      manualReadOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['web'],
      validProjectIdSet: new Set(['web']),
      repoPathByProjectId: new Map([['web', '/repos/web']]),
      workspacePathByProjectId: new Map([['web', '/repos/web']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['web', 'git']]),
      hasRegisteredProjects: true,
    };
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      registrySnapshot,
      workspaceArchitectListPlans: mock(async () => ({ activePlanId: null, plans: [] })),
      workspaceArchitectActivatePlanHead:
        runtimeHead as typeof actualTauriIpc.workspaceArchitectActivatePlanHead,
    });

    const activation = await service.getArchitectPlanActivationPayload(
      branchName,
      legacyPlan.id,
    );

    expect(runtimeHead).toHaveBeenCalledTimes(1);
    expect(activation).toBeNull();
  });

  it('rejects a full runtime head without a replica scope key', async () => {
    const planId = 'runtime-project-only-head';
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'web',
      scopedProjectIds: ['web'],
      actionableProjectIds: ['web'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['web']),
      readOnlyProjectIdSet: new Set<string>(),
      manualReadOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['web'],
      validProjectIdSet: new Set(['web']),
      repoPathByProjectId: new Map([['web', '/repos/web']]),
      workspacePathByProjectId: new Map([['web', '/repos/web']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['web', 'git']]),
      hasRegisteredProjects: true,
    };
    const runtimeHead = mock(async () => ({
      plan: {
        id: planId,
        slug: planId,
        title: 'Incomplete runtime identity',
        description: 'The project id alone cannot identify a physical replica.',
        status: 'draft',
        targetBranch: branchName,
        projectId: 'web',
        projectIds: ['web'],
        createdAt: '2026-08-30T09:00:00.000Z',
        updatedAt: '2026-08-30T09:00:00.000Z',
        nodes: [],
        predictedBranches: [],
      },
      conversationId: 'runtime-project-only-conversation',
      sharedConversation: false,
      targetBranch: branchName,
      replicaScopeKey: null,
      replicaProjectId: 'web',
      resolutionMode: 'full',
      chatTranscriptRevision: 'chat-project-only',
      chatMessageCount: 1,
    }));
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      registrySnapshot,
      workspaceArchitectListPlans: mock(async () => ({ activePlanId: null, plans: [] })),
      workspaceArchitectActivatePlanHead:
        runtimeHead as typeof actualTauriIpc.workspaceArchitectActivatePlanHead,
    });

    await expect(
      service.getArchitectPlanActivationPayload(branchName, planId),
    ).rejects.toThrow('incomplete transcript replica identity');
  });

  it('keeps a scope-less blank runtime head self-contained', async () => {
    const planId = 'runtime-blank-head';
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'web',
      scopedProjectIds: ['web'],
      actionableProjectIds: ['web'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['web']),
      readOnlyProjectIdSet: new Set<string>(),
      manualReadOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['web'],
      validProjectIdSet: new Set(['web']),
      repoPathByProjectId: new Map([['web', '/repos/web']]),
      workspacePathByProjectId: new Map([['web', '/repos/web']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['web', 'git']]),
      hasRegisteredProjects: true,
    };
    const runtimeHead = mock(async () => ({
      plan: {
        id: planId,
        slug: planId,
        title: 'New plan',
        description: '',
        status: 'draft',
        targetBranch: branchName,
        projectId: 'web',
        projectIds: ['web'],
        createdAt: '2026-08-30T09:00:00.000Z',
        updatedAt: '2026-08-30T09:00:00.000Z',
        nodes: [],
        predictedBranches: [],
      },
      conversationId: null,
      sharedConversation: false,
      targetBranch: branchName,
      replicaScopeKey: null,
      replicaProjectId: null,
      resolutionMode: 'blank_fast_path',
      chatTranscriptRevision: null,
      chatMessageCount: 0,
    }));
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      registrySnapshot,
      workspaceArchitectListPlans: mock(async () => ({ activePlanId: null, plans: [] })),
      workspaceArchitectActivatePlanHead:
        runtimeHead as typeof actualTauriIpc.workspaceArchitectActivatePlanHead,
    });

    const activation = await service.getArchitectPlanActivationPayload(branchName, planId);

    expect(activation?.resolutionMode).toBe('blank_fast_path');
    expect(activation?.chatMessagesLoaded).toBe(true);
    expect(activation?.chatMessages).toEqual([]);
  });

  it('keeps an exact runtime transcript pinned when scope eligibility changes after head loading', async () => {
    const planId = 'runtime-scope-transition';
    const replicaScopeKey = 'project:web:/repos/web';
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'web',
      scopedProjectIds: ['web'],
      actionableProjectIds: ['web'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['web']),
      readOnlyProjectIdSet: new Set<string>(),
      manualReadOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['web'],
      validProjectIdSet: new Set(['web']),
      repoPathByProjectId: new Map([['web', '/repos/web']]),
      workspacePathByProjectId: new Map([['web', '/repos/web']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['web', 'git']]),
      hasRegisteredProjects: true,
    };
    const workspaceScopeCalls: Array<{
      operation: string;
      workspaceScope?: WorkspaceScope;
    }> = [];
    const runtimeHead = mock(async () => ({
      plan: {
        id: planId,
        slug: planId,
        title: 'Runtime scope transition',
        description: 'Keep the transcript attached to the selected replica.',
        status: 'draft',
        targetBranch: branchName,
        projectId: 'web',
        projectIds: ['web'],
        createdAt: '2026-08-30T10:00:00.000Z',
        updatedAt: '2026-08-30T10:00:00.000Z',
        nodes: [],
        predictedBranches: [],
      },
      conversationId: null,
      sharedConversation: false,
      targetBranch: branchName,
      replicaScopeKey,
      replicaProjectId: 'web',
      resolutionMode: 'full',
      chatTranscriptRevision: 'chat-revision-1',
      chatMessageCount: 1,
    }));
    const runtimeChat = mock(async () => ({
      planId,
      targetBranch: branchName,
      replicaScopeKey,
      replicaProjectId: 'web',
      transcriptRevision: 'chat-revision-1',
      messageCount: 1,
      messages: [{
        id: 'runtime-message-1',
        role: 'assistant',
        content: 'Transcript from the exact Git replica.',
        createdAt: '2026-08-30T10:01:00.000Z',
      }],
    }));
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      registrySnapshot,
      workspaceScopeCalls,
      workspaceArchitectListPlans: mock(async () => ({ activePlanId: null, plans: [] })),
      workspaceArchitectActivatePlanHead:
        runtimeHead as typeof actualTauriIpc.workspaceArchitectActivatePlanHead,
      workspaceArchitectActivatePlanChat:
        runtimeChat as typeof actualTauriIpc.workspaceArchitectActivatePlanChat,
    });

    const activation = await service.getArchitectPlanActivationPayload(branchName, planId);
    expect(activation?.replicaScopeKey).toBe(replicaScopeKey);
    const workspaceCallCountAfterHead = workspaceScopeCalls.length;
    registrySnapshot.executionModeByProjectId.set('web', 'direct');

    const transcript = await service.getArchitectPlanChatTranscript(branchName, planId, {
      replicaScopeKey: activation?.replicaScopeKey,
      replicaProjectId: activation?.replicaProjectId,
      expectedTranscriptRevision: activation?.chatTranscriptRevision,
      expectedMessageCount: activation?.chatMessageCount,
    });

    expect(runtimeChat).toHaveBeenCalledTimes(1);
    expect(transcript?.messages[0]?.content).toBe('Transcript from the exact Git replica.');
    expect(workspaceScopeCalls).toHaveLength(workspaceCallCountAfterHead);
  });

  it('rejects a project-only transcript request before runtime or legacy reads', async () => {
    const runtimeChat = mock(async () => null);
    const workspaceScopeCalls: Array<{
      operation: string;
      workspaceScope?: WorkspaceScope;
    }> = [];
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceScopeCalls,
      workspaceArchitectActivatePlanChat:
        runtimeChat as typeof actualTauriIpc.workspaceArchitectActivatePlanChat,
    });

    await expect(
      service.getArchitectPlanChatTranscript(branchName, 'project-only-transcript', {
        replicaProjectId: 'web',
        expectedTranscriptRevision: 'chat-project-only',
        expectedMessageCount: 1,
      }),
    ).rejects.toThrow('transcript replica identity is incomplete');
    expect(runtimeChat).not.toHaveBeenCalled();
    expect(workspaceScopeCalls).toEqual([]);
  });

  it('keeps persisted direct plan targets when direct editing becomes blocked', async () => {
    const baseSnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'docs',
      scopedProjectIds: ['docs'],
      actionableProjectIds: ['docs'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['docs']),
      readOnlyProjectIdSet: new Set<string>(),
      manualReadOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['docs'],
      validProjectIdSet: new Set(['docs']),
      repoPathByProjectId: new Map(),
      workspacePathByProjectId: new Map([['docs', '/repos/docs']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['docs', 'direct']]),
      hasRegisteredProjects: true,
    };
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/docs': {},
    };
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot: baseSnapshot,
      filesByWorkspacePath,
    });
    const created = await service.createArchitectPlan({
      branchName,
      planId: 'direct-plan-blocked-after-reload',
      projectIds: ['docs'],
    });

    const blockedSnapshot: ValidProjectRegistrySnapshot = {
      ...baseSnapshot,
      actionableProjectIds: [],
      readOnlyProjectIds: ['docs'],
      actionableProjectIdSet: new Set<string>(),
      readOnlyProjectIdSet: new Set(['docs']),
      executionModeByProjectId: new Map(),
    };
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot: blockedSnapshot,
      filesByWorkspacePath,
    });

    const reloaded = await service.getArchitectPlan(branchName, created.id);
    expect(reloaded?.projectIds).toEqual(['docs']);
    expect(reloaded?.executionModesByProjectId).toEqual({ docs: 'direct' });
  });

  it('flushes task execution metadata only for persisted Git targets in a mixed plan', async () => {
    const projects = [
      {
        id: 'docs',
        path: '/repos/docs',
        isReadOnly: false,
        gitSetupState: 'not_git' as 'not_git' | 'ready',
        directEdit: true,
      },
      {
        id: 'api',
        path: '/repos/api',
        isReadOnly: false,
        gitSetupState: 'ready' as const,
        directEdit: false,
      },
    ];
    registerAppStateGetter(() => ({ standaloneProjects: projects, projectGroups: [] }));
    const initialSnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'docs',
      scopedProjectIds: ['docs'],
      actionableProjectIds: ['docs', 'api'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['docs', 'api']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['docs', 'api'],
      validProjectIdSet: new Set(['docs', 'api']),
      repoPathByProjectId: new Map([['api', '/repos/api']]),
      workspacePathByProjectId: new Map([
        ['docs', '/repos/docs'],
        ['api', '/repos/api'],
      ]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([
        ['docs', 'direct'],
        ['api', 'git'],
      ]),
      hasRegisteredProjects: true,
    };
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/docs': {},
      '/repos/api': {},
    };
    const macroBranchCommitIfDirty = mock(async ({ workspacePath }: { workspacePath?: string | null } = {}) => ({
      branch: '@macro',
      state: 'clean' as const,
      worktree_path: `${workspacePath}/.git/macro-metadata-worktree`,
      is_dirty: false,
      has_origin: false,
      has_upstream: false,
      ahead: 0,
      behind: 0,
      conflicted_files: [],
      committed: false,
      commit_hash: null,
      reason: null,
      next_action: null,
      output: '',
      error: null,
    }));
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot: initialSnapshot,
      filesByWorkspacePath,
      macroBranchCommitIfDirty,
    });
    await service.createArchitectPlan({
      branchName,
      planId: 'mixed-transition-plan',
      projectIds: ['docs', 'api'],
      nodes: [{
        id: 'mixed-task',
        title: 'Update docs and API',
        type: 'task',
        status: 'pending',
        dependencies: [],
        assignedBranch: '',
        projectId: 'docs',
        projectIds: ['docs', 'api'],
        executionModesByProjectId: { docs: 'direct', api: 'git' },
      }],
    });

    projects[0]!.gitSetupState = 'ready';
    projects[0]!.directEdit = false;
    const transitionedSnapshot: ValidProjectRegistrySnapshot = {
      ...initialSnapshot,
      repoPathByProjectId: new Map([
        ['docs', '/repos/docs'],
        ['api', '/repos/api'],
      ]),
      executionModeByProjectId: new Map([
        ['docs', 'git'],
        ['api', 'git'],
      ]),
    };
    storage.clear();
    macroBranchCommitIfDirty.mockClear();
    const { clearMacroMetadataCoordinatorForTests } = await import('./macroMetadataCoordinator');
    clearMacroMetadataCoordinatorForTests();
    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/docs',
      registrySnapshot: transitionedSnapshot,
      filesByWorkspacePath,
      macroBranchCommitIfDirty,
    });

    await service.writeArchitectTaskExecution({
      branchName,
      planId: 'mixed-transition-plan',
      execution: {
        taskId: 'mixed-task',
        title: 'Update docs and API',
        completedAt: '2026-08-29T12:00:00.000Z',
        repositories: [{
          projectId: 'api',
          repoPath: '/repos/api',
          branchName: 'feature/mixed-task',
          planBranchName: 'plan/mixed-transition-plan',
        }],
      },
    });

    expect(macroBranchCommitIfDirty.mock.calls.map(([params]) => params?.workspacePath)).toEqual([
      '/repos/api',
    ]);
    expect(filesByWorkspacePath['/repos/docs'][
      'branches/develop/plans/mixed-transition-plan/tasks/mixed-task/executed.md'
    ]).toContain('Update docs and API');
  });

  it('recovers a mixed direct and Git replica mutation with the full workspace key', async () => {
    registerAppStateGetter(() => ({
      standaloneProjects: [
        {
          id: 'docs',
          path: '/repos/docs',
          isReadOnly: false,
          gitSetupState: 'not_git',
          directEdit: true,
        },
        {
          id: 'api',
          path: '/repos/api',
          isReadOnly: false,
          gitSetupState: 'ready',
          directEdit: false,
        },
      ],
      projectGroups: [],
    }));
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: 'docs',
      scopedProjectIds: ['docs', 'api'],
      actionableProjectIds: ['docs', 'api'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['docs', 'api']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['docs', 'api'],
      validProjectIdSet: new Set(['docs', 'api']),
      repoPathByProjectId: new Map([['api', '/repos/api']]),
      workspacePathByProjectId: new Map([
        ['docs', '/repos/docs'],
        ['api', '/repos/api'],
      ]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([
        ['docs', 'direct'],
        ['api', 'git'],
      ]),
      hasRegisteredProjects: true,
    };
    const appSettings = new Map<string, string>();
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/docs': {},
      '/repos/api': {},
    };

    service = await loadArchitectPlanService({
      tauriAvailable: true,
      appSettings,
      workspaceRoot: '/repos/docs',
      registrySnapshot,
      filesByWorkspacePath,
      failWriteOnce: ({ workspacePath }) => workspacePath === '/repos/api',
    });

    await expect(service.createArchitectPlan({
      branchName,
      planId: 'mixed-recovery-plan',
      projectIds: ['docs', 'api'],
      nodes: [{
        id: 'mixed-task',
        title: 'Update docs and API',
        type: 'task',
        status: 'pending',
        dependencies: [],
        assignedBranch: '',
        projectId: 'docs',
        projectIds: ['docs', 'api'],
        executionModesByProjectId: { docs: 'direct', api: 'git' },
      }],
    })).rejects.toThrow('Injected replica write failure');

    const pendingBeforeRecovery = JSON.parse(
      appSettings.get('pendingArchitectPlanReplicaMutations:v1') ?? '[]',
    ) as Array<{ workspaceKey: string }>;
    expect(pendingBeforeRecovery).toHaveLength(1);
    expect(JSON.parse(pendingBeforeRecovery[0]!.workspaceKey)).toEqual(['/repos/api', '/repos/docs']);

    service = await loadArchitectPlanService({
      tauriAvailable: true,
      appSettings,
      workspaceRoot: '/repos/docs',
      registrySnapshot,
      filesByWorkspacePath,
    });
    const readPaths: string[] = [];
    const readScopes: Array<{ operation: string; workspaceScope?: WorkspaceScope }> = [];
    filesByWorkspacePath['/repos/docs']['branches/develop/plans/mixed-recovery-plan/artifacts/large.txt'] = 'Large artifact body';
    service = await loadArchitectPlanService({ tauriAvailable: true, appSettings, workspaceRoot: '/repos/docs', registrySnapshot, filesByWorkspacePath, readPaths, workspaceScopeCalls: readScopes });
    const beforeReadFiles = JSON.stringify(filesByWorkspacePath);
    const beforeReadSettings = [...appSettings];
    expect(await service.readArchitectPlanSnapshot(branchName, 'unrelated-missing-plan')).toBeNull();
    await service.readArchitectPlanSnapshot(branchName, 'mixed-recovery-plan');
    expect(JSON.stringify(filesByWorkspacePath)).toBe(beforeReadFiles);
    expect([...appSettings]).toEqual(beforeReadSettings);
    expect(readPaths.some(path => path.includes('/artifacts/') || path.endsWith('/chat.jsonl'))).toBe(false);
    expect(readScopes.filter(call => call.operation === 'read').every(call => call.workspaceScope === 'direct' || call.workspaceScope === 'metadata_existing')).toBe(true);
    await expect(service.updateArchitectPlan({ branchName, planId: 'mixed-recovery-plan', description: 'Guarded update',
      beforeEffect: async () => { throw new Error('authorization revoked'); },
    })).rejects.toThrow('authorization revoked');
    expect(JSON.stringify(filesByWorkspacePath)).toBe(beforeReadFiles);
    expect([...appSettings]).toEqual(beforeReadSettings);
    await service.listArchitectPlans(branchName, true, true);

    expect(JSON.parse(
      appSettings.get('pendingArchitectPlanReplicaMutations:v1') ?? '[]',
    )).toEqual([]);
    expect(JSON.parse(
      appSettings.get('pendingArchitectPlanReplicaMutationsQuarantine:v1') ?? '[]',
    )).toEqual([]);
    expect(filesByWorkspacePath['/repos/docs'][
      'branches/develop/plans/mixed-recovery-plan/plan.json'
    ]).toBeDefined();
    expect(filesByWorkspacePath['/repos/api'][
      'branches/develop/plans/mixed-recovery-plan/plan.json'
    ]).toBeDefined();
  });

  it('removes orphaned planned metadata while preserving executed task history', async () => {
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: null,
      scopedProjectIds: [],
      actionableProjectIds: ['web'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['web']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['web'],
      validProjectIdSet: new Set(['web']),
      repoPathByProjectId: new Map([['web', '/repos/web']]),
      workspacePathByProjectId: new Map([['web', '/repos/web']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['web', 'git']]),
      hasRegisteredProjects: true,
    };
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/web': {},
    };

    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/web',
      registrySnapshot,
      filesByWorkspacePath,
    });

    await service.createArchitectPlan({
      branchName,
      planId: 'plan-task-metadata',
      projectIds: ['web'],
      nodes: [
        {
          id: 'task-keep',
          title: 'Keep planned file',
          description: 'Still in the plan',
          type: 'task',
          status: 'pending',
          dependencies: [],
          assignedBranch: 'feature/keep-planned-file',
          projectId: 'web',
          projectIds: ['web'],
        },
        {
          id: 'task-remove',
          title: 'Remove planned file',
          description: 'Will disappear from the plan',
          type: 'task',
          status: 'pending',
          dependencies: [],
          assignedBranch: 'feature/remove-planned-file',
          projectId: 'web',
          projectIds: ['web'],
        },
      ],
    });

    filesByWorkspacePath['/repos/web'][
      'branches/develop/plans/plan-task-metadata/tasks/task-remove/executed.md'
    ] = '# Executed task';

    await service.updateArchitectPlan({
      branchName,
      planId: 'plan-task-metadata',
      nodes: [
        {
          id: 'task-keep',
          title: 'Keep planned file',
          description: 'Still in the plan',
          type: 'task',
          status: 'pending',
          dependencies: [],
          assignedBranch: 'feature/keep-planned-file',
          projectId: 'web',
          projectIds: ['web'],
        },
      ],
    });

    expect(
      filesByWorkspacePath['/repos/web'][
        'branches/develop/plans/plan-task-metadata/tasks/task-keep/planned.md'
      ]
    ).toContain('Keep planned file');
    expect(
      filesByWorkspacePath['/repos/web'][
        'branches/develop/plans/plan-task-metadata/tasks/task-remove/planned.md'
      ]
    ).toBeUndefined();
    expect(
      filesByWorkspacePath['/repos/web'][
        'branches/develop/plans/plan-task-metadata/tasks/task-remove/executed.md'
      ]
    ).toBe('# Executed task');
    filesByWorkspacePath['/repos/web']['branches/develop/plans/plan-task-metadata/tasks/orphan/planned.md'] = 'Orphan';
    service = await loadArchitectPlanService({ tauriAvailable: true, workspaceRoot: '/repos/web', registrySnapshot, filesByWorkspacePath,
      failDelete: path => path.endsWith('/orphan/planned.md'),
    });
    await expect(service.updateArchitectPlan({ branchName, planId: 'plan-task-metadata', description: 'Guarded change',
      beforeEffect: async () => undefined,
    })).rejects.toThrow('content_unavailable');
    expect(filesByWorkspacePath['/repos/web']['branches/develop/plans/plan-task-metadata/tasks/orphan/planned.md']).toBe('Orphan');
  });

  it('keeps foreign plan fields and orphaned planned files during a Pilot task rename', async () => {
    const registrySnapshot: ValidProjectRegistrySnapshot = {
      selectedGroupId: null,
      selectedProjectId: null,
      scopedProjectIds: [],
      actionableProjectIds: ['web'],
      readOnlyProjectIds: [],
      actionableProjectIdSet: new Set(['web']),
      readOnlyProjectIdSet: new Set<string>(),
      validProjectIds: ['web'],
      validProjectIdSet: new Set(['web']),
      repoPathByProjectId: new Map([['web', '/repos/web']]),
      workspacePathByProjectId: new Map([['web', '/repos/web']]),
      gitFlowSettingsByProjectId: new Map(),
      executionModeByProjectId: new Map([['web', 'git']]),
      hasRegisteredProjects: true,
    };
    const filesByWorkspacePath: Record<string, Record<string, string>> = {
      '/repos/web': {},
    };

    service = await loadArchitectPlanService({
      tauriAvailable: true,
      workspaceRoot: '/repos/web',
      registrySnapshot,
      filesByWorkspacePath,
    });
    const created = await service.createArchitectPlan({
      branchName,
      planId: 'pilot-task-rename',
      projectIds: ['web'],
      nodes: [
        {
          id: 'task-primary',
          title: 'Primary task',
          type: 'task',
          status: 'pending',
          dependencies: [],
          assignedBranch: 'feature/primary',
          projectId: 'web',
          projectIds: ['web'],
        },
        {
          id: 'task-foreign',
          title: 'Foreign task',
          type: 'task',
          status: 'pending',
          dependencies: [],
          assignedBranch: 'feature/foreign',
          projectId: 'web',
          projectIds: ['web'],
        },
      ],
    });

    const planPath = 'branches/develop/plans/pilot-task-rename/plan.json';
    const indexPath = 'branches/develop/plans/index.json';
    const manifestPath = 'branches/develop/plans/pilot-task-rename/manifest.json';
    const rawPlan = JSON.parse(filesByWorkspacePath['/repos/web'][planPath] || '{}') as Record<string, any>;
    rawPlan.foreignPlanField = { keep: true };
    rawPlan.nodes[1].foreignNodeField = { keep: true };
    filesByWorkspacePath['/repos/web'][planPath] = JSON.stringify(rawPlan, null, 2);
    const rawIndex = JSON.parse(filesByWorkspacePath['/repos/web'][indexPath] || '{}') as Record<string, any>;
    rawIndex.foreignIndexField = { keep: true };
    rawIndex.plans[0].foreignSummaryField = { keep: true };
    filesByWorkspacePath['/repos/web'][indexPath] = JSON.stringify(rawIndex, null, 2);
    const rawManifest = JSON.parse(filesByWorkspacePath['/repos/web'][manifestPath] || '{}') as Record<string, any>;
    rawManifest.foreignManifestField = { keep: true };
    filesByWorkspacePath['/repos/web'][manifestPath] = JSON.stringify(rawManifest, null, 2);
    const orphanPath = 'branches/develop/plans/pilot-task-rename/tasks/orphan/planned.md';
    filesByWorkspacePath['/repos/web'][orphanPath] = 'Keep this orphan for desktop inspection';

    await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      nodes: created.nodes.map((node: ArchitectPlanRecord['nodes'][number]) => node.id === 'task-primary'
        ? { ...node, title: 'Renamed primary task' }
        : node),
      pilotTaskId: 'task-primary',
      beforeEffect: async () => undefined,
    });

    const persistedPlan = JSON.parse(filesByWorkspacePath['/repos/web'][planPath] || '{}');
    expect(persistedPlan.foreignPlanField).toEqual({ keep: true });
    expect(persistedPlan.nodes[1].foreignNodeField).toEqual({ keep: true });
    const persistedIndex = JSON.parse(filesByWorkspacePath['/repos/web'][indexPath] || '{}');
    expect(persistedIndex.foreignIndexField).toEqual({ keep: true });
    expect(persistedIndex.plans[0].foreignSummaryField).toEqual({ keep: true });
    const persistedManifest = JSON.parse(filesByWorkspacePath['/repos/web'][manifestPath] || '{}');
    expect(persistedManifest.foreignManifestField).toEqual({ keep: true });
    expect(filesByWorkspacePath['/repos/web'][orphanPath]).toBe('Keep this orphan for desktop inspection');
    expect(filesByWorkspacePath['/repos/web'][
      'branches/develop/plans/pilot-task-rename/tasks/task-primary/planned.md'
    ]).toContain('Renamed primary task');
    const beforeNoop = JSON.stringify(filesByWorkspacePath);
    const renamed = await service.readArchitectPlanSnapshot(branchName, created.id);
    await service.updateArchitectPlan({
      branchName, planId: created.id, nodes: renamed!.nodes,
      pilotTaskId: 'task-primary', beforeEffect: async () => undefined,
    });
    expect(JSON.stringify(filesByWorkspacePath)).toBe(beforeNoop);
  });

  it('does not treat unscoped legacy plans as visible inside a selected project scope', () => {
    const legacyUnscopedPlan: ArchitectPlanSummary = {
      id: 'legacy-unscoped',
      slug: 'legacy-unscoped',
      title: 'legacy-unscoped',
      label: 'new plan',
      description: '',
      status: 'draft',
      targetBranch: branchName,
      projectId: undefined,
      projectIds: [],
      expectedProjectIds: [],
      createdAt: '2026-03-19T00:00:00.000Z',
      updatedAt: '2026-03-19T00:00:00.000Z',
      nodeCount: 0,
    };

    expect(service.isArchitectPlanVisibleForScope(legacyUnscopedPlan, ['web'])).toBe(false);
    expect(service.isArchitectPlanVisibleForScope(legacyUnscopedPlan, [])).toBe(true);
    expect(service.planMatchesProjectId(legacyUnscopedPlan, 'web')).toBe(false);
  });

  it('treats physically available plan replicas as visible in the selected project scope', () => {
    const stalePlanFromSelectedRepo: ArchitectPlanSummary = {
      id: 'renamed-project-plan',
      slug: 'renamed-project-plan',
      title: 'Renamed project plan',
      label: 'Renamed project plan',
      description: '',
      status: 'draft',
      targetBranch: branchName,
      projectId: 'project-sample-app-1780329499166',
      projectIds: ['project-sample-app-1780329499166'],
      expectedProjectIds: ['project-sample-app-1780329499166'],
      availableProjectIds: ['project-sample-sales-1780653766405'],
      createdAt: '2026-03-19T00:00:00.000Z',
      updatedAt: '2026-03-19T00:00:00.000Z',
      nodeCount: 11,
    };

    expect(
      service.isArchitectPlanVisibleForScope(stalePlanFromSelectedRepo, [
        'project-sample-sales-1780653766405',
      ])
    ).toBe(true);
    expect(
      service.resolvePlanProjectContextId(
        stalePlanFromSelectedRepo,
        'project-sample-sales-1780653766405'
      )
    ).toBe('project-sample-sales-1780653766405');
  });

  it('keeps isolated factories independent of facade spies while sharing the branch queue', async () => {
    const facade = await import('./architectPlanService');
    const commands = (await import('./architectPlanMutationService')).createArchitectPlanMutationService();
    const queries = (await import('./architectPlanReadService')).createArchitectPlanReadService();
    const isolated = service.createArchitectPlanService();
    const created = await commands.createArchitectPlan({
      branchName, planId: 'factory-concurrency',
      nodes: ['a', 'b'].map((id) => ({
        id, title: id, type: 'task' as const, status: 'pending' as const, dependencies: [],
      })),
    });
    const active = await commands.createArchitectPlan({ branchName, planId: 'active-factory-plan' });
    const get = spyOn(facade, 'getArchitectPlan').mockImplementation(isolated.getArchitectPlan);
    const update = spyOn(facade, 'updateArchitectPlan').mockImplementation(isolated.updateArchitectPlan);
    const mutate = spyOn(facade, 'mutateArchitectPlanTaskStatus').mockImplementation(isolated.mutateArchitectPlanTaskStatus);
    try {
      await Promise.all([
        facade.mutateArchitectPlanTaskStatus({ branchName, planId: created.id }, (plan) => ({
          nodes: plan.nodes.map((node) => node.id === 'a' ? { ...node, status: 'completed' } : node),
        })),
        commands.updateArchitectPlan({ branchName, planId: created.id, description: 'Parallel metadata', setActive: false }),
        commands.mutateArchitectPlan({ branchName, planId: created.id }, (plan) => ({
          nodes: plan.nodes.map((node) => node.id === 'b' ? { ...node, status: 'in-progress' } : node),
        })),
      ]);
      const persisted = await facade.getArchitectPlan(branchName, created.id);
      expect(persisted?.nodes.map((node) => node.status)).toEqual(['completed', 'in-progress']);
      expect(persisted?.description).toBe('Parallel metadata');
      expect((await queries.listArchitectPlans(branchName)).activePlanId).toBe(active.id);
      await expect(commands.updateArchitectPlan({ branchName, planId: created.id,
        expectedRevision: created.revision, description: 'Stale metadata',
      })).rejects.toThrow('plan revision changed before mutation');
    } finally {
      get.mockRestore();
      update.mockRestore();
      mutate.mockRestore();
    }
  });

  it('releases the branch mutation queue when a task transition cannot be derived', async () => {
    const created = await service.createArchitectPlan({ branchName, planId: 'failed-transition' });
    await expect(service.mutateArchitectPlanTaskStatus({ branchName, planId: created.id }, () => {
      throw new Error('Transition rejected');
    })).rejects.toThrow('Transition rejected');
    expect((await service.getArchitectPlan(branchName, created.id))?.revision).toBe(created.revision);
    const updated = await service.updateArchitectPlan({ branchName, planId: created.id, description: 'Queue released' });
    expect(updated.description).toBe('Queue released');
    expect(updated.revision).toBe((created.revision ?? 1) + 1);
  });

  it('does not bump revision when updating a plan with identical semantic content', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000990',
      label: 'Plan stable',
      description: 'Keep this plan unchanged.',
    });

    const updated = await service.updateArchitectPlan({
      branchName,
      planId: created.id,
      label: 'Plan stable',
      description: 'Keep this plan unchanged.',
    });

    expect(updated.updatedAt).toBe(created.updatedAt);
    expect(updated.revision).toBe(created.revision);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects an unusable expected revision', async (expectedRevision) => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000990-invalid-expected-revision',
    });

    await expect(
      service.updateArchitectPlan({
        branchName,
        planId: created.id,
        expectedRevision,
        description: 'This update must not persist.',
      }),
    ).rejects.toThrow('Expected architect plan revision must be a positive integer.');
  });

  it('preserves a durable update that lands after a strategy preview was read', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000991-preview-race',
      description: 'Original strategy',
    });
    const guard = await import('./architectStrategyMutationGuard');
    const preview = guard.prepareStrategyMutationPreview({
      source: 'strategy_generate',
      plan: created,
      candidateNodes: created.nodes,
      metadataUpdate: { description: 'Preview strategy' },
    });
    let durableUpdate: Promise<ArchitectPlanRecord> | undefined;

    await expect(
      guard.applyStrategyMutationPreview(
        { preview },
        {
          getArchitectPlan: async (targetBranch, planId) => {
            const planAtPreviewRead = await service.getArchitectPlan(targetBranch, planId);
            durableUpdate = service.updateArchitectPlan({
              branchName: targetBranch,
              planId,
              description: 'Durable strategy update',
            });
            await durableUpdate;
            return planAtPreviewRead;
          },
          updateArchitectPlan: service.updateArchitectPlan,
          provisionPlanBranches: async () => {
            throw new Error('Preview provisioning should not start after a revision conflict.');
          },
        },
      ),
    ).rejects.toThrow('plan revision changed before mutation');

    await durableUpdate;
    const reloaded = await service.getArchitectPlan(branchName, created.id);
    expect(reloaded?.description).toBe('Durable strategy update');
    expect(reloaded?.revision).toBe((created.revision || 1) + 1);
  });

  it('does not bump revision when saving an identical chat transcript twice', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000992',
    });
    const transcript = [
      {
        id: 'msg-1',
        role: 'assistant' as const,
        content: 'Quel est le cadrage produit ?',
        createdAt: '2026-04-14T12:05:00.000Z',
      },
    ];

    await service.saveArchitectPlanChatMessages(branchName, created.id, transcript);
    const afterFirstSave = await service.getArchitectPlan(branchName, created.id);
    await service.saveArchitectPlanChatMessages(branchName, created.id, transcript);
    const afterSecondSave = await service.getArchitectPlan(branchName, created.id);

    expect(afterFirstSave?.updatedAt).toBe(afterSecondSave?.updatedAt);
    expect(afterFirstSave?.revision).toBe(afterSecondSave?.revision);
  });

  it('persists the lightweight chat count in architect plan summaries', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000993',
    });

    await service.saveArchitectPlanChatMessages(branchName, created.id, [
      {
        id: 'msg-1',
        role: 'assistant',
        content: 'We should retry the payment intent.',
        createdAt: '2026-04-14T12:05:00.000Z',
      },
    ]);

    const listed = await service.listArchitectPlans(branchName, true, true);
    const summary = listed.plans.find(
      (plan: ArchitectPlanSummary) => plan.id === created.id,
    );

    expect(summary?.chatMessageCount).toBe(1);
  });

  it('binds a blank plan conversation without loading or mutating blank content', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000000994',
    });

    const bound = await service.bindArchitectPlanConversation({
      branchName,
      planId: created.id,
      conversationId: 'conv-blank',
    });

    expect(bound.conversationId).toBe('conv-blank');

    const listed = await service.listArchitectPlans(branchName, true, true);
    const summary = listed.plans.find(
      (plan: ArchitectPlanSummary) => plan.id === created.id,
    );
    const payload = await service.getArchitectPlanActivationPayload(
      branchName,
      created.id,
    );

    expect(summary?.conversationId).toBe('conv-blank');
    expect(summary?.chatMessageCount).toBe(0);
    expect(payload?.conversationId).toBe('conv-blank');
    expect(payload?.chatMessages).toHaveLength(0);
  });

  it('creates an AgSDL blueprint snapshot atomically with its source and annexes', async () => {
    const agsdl = { source: '{ "opaque":900719925474099312345 }', annexes: { guidance: 'Synthetic release guidance' } };
    const created = await service.createArchitectPlan({ branchName, planId: 'blueprint-snapshot', label: 'Release blueprint', setActive: false, agsdl });
    expect(created.agsdl).toEqual({ ...agsdl, revision: 1 });
    expect(created.revision).toBe(1);
    expect((await service.getArchitectPlan(branchName, created.id))?.agsdl).toEqual({ ...agsdl, revision: 1 });
    const listing = await service.listArchitectPlans(branchName);
    expect(listing.plans.find((plan: ArchitectPlanSummary) => plan.id === created.id)?.hasAgsdl).toBe(true);
    expect(listing.activePlanId).not.toBe(created.id);
  });

  it('can resolve an activation conversation from the stored plan when its summary is stale', async () => {
    const plan = await service.createArchitectPlan({
      branchName,
      planId: 'notification-owner',
      agsdl: { source: '', annexes: {} },
    });
    await service.bindArchitectPlanConversation({ branchName, planId: plan.id, conversationId: 'stored-owner' });
    const listed = await service.listArchitectPlans(branchName);
    const summaryHint = {
      ...listed.plans.find((candidate: ArchitectPlanSummary) => candidate.id === plan.id)!,
      conversationId: 'stale-owner',
    };
    await service.getArchitectPlanActivationPayload(branchName, plan.id, { summaryHint });
    const payload = await service.getArchitectPlanActivationPayload(branchName, plan.id, {
      summaryHint,
      requireStoredConversation: true,
    });
    expect(payload?.conversationId).toBe('stored-owner');
  });

  it.each(['main', 'refs/heads/develop', undefined])(
    'checks the raw plan branch of an exact filesystem activation: %s',
    async (storedBranch) => {
      const root = '/repos/web';
      const planId = 'branch-owner';
      const conversationId = 'stored-conversation';
      const stamp = '2026-06-01T08:00:00.000Z';
      const agsdl = { source: '{"contract":"agsdl-0.3.0","id":"branch-owner","agents":{}}', annexes: {}, revision: 1 };
      const summaryHint = {
        id: planId, slug: planId, title: 'Branch owner', description: '', status: 'draft' as const,
        hasAgsdl: true, targetBranch: branchName, conversationId, createdAt: stamp, updatedAt: stamp, nodeCount: 0,
      };
      service = await loadArchitectPlanService({
        tauriAvailable: true,
        workspaceRoot: root,
        filesByWorkspacePath: { [root]: {
          [getPlanJsonPath(branchName, planId)]: JSON.stringify({
            ...summaryHint, targetBranch: storedBranch, nodes: [], predictedBranches: [], agsdl,
          }),
          [getPlanManifestPath(branchName, planId)]: JSON.stringify({
            targetBranch: branchName, conversation: { conversationId, messageCount: 0 },
          }),
        } },
      });
      const permissive = await service.getArchitectPlanActivationPayload(branchName, planId, { summaryHint });
      expect(permissive?.plan.targetBranch).toBe(branchName);
      const exact = await service.getArchitectPlanActivationPayload(branchName, planId, {
        summaryHint, requireStoredConversation: true,
      });
      if (storedBranch === 'main') {
        expect(exact).toBeNull();
      } else {
        expect(exact?.plan.targetBranch).toBe(branchName);
        expect(exact?.conversationId).toBe(conversationId);
      }
    },
  );

  it.each(['local', 'filesystem'])('reopens AgSDL from an old mixed %s index without changing the stored data', async (backend) => {
    const projectRoot = '/repos/web';
    const indexPath = getIndexPath(branchName);
    const indexKey = localIndexKey(branchName);
    const stamp = '2026-06-01T08:00:00.000Z';
    const summary = (id: string): ArchitectPlanSummary => ({
      id,
      slug: id,
      title: id,
      status: 'draft',
      targetBranch: branchName,
      label: DEFAULT_NEW_PLAN_LABEL,
      description: '',
      createdAt: stamp,
      updatedAt: stamp,
      nodeCount: 0,
    });
    const agsdl = {
      source: '{ "contract":"agsdl-0.3.0", "id":"test", "agents":{} }',
      annexes: { note: 'Example' },
      revision: 1,
    };
    const system = { ...summary('system'), nodes: [], predictedBranches: [], agsdl };
    const software = { ...summary('software'), nodes: [], predictedBranches: [] };
    const index = JSON.stringify({
      version: 2,
      activePlanId: software.id,
      reservedPlanSlugs: ['reserved'],
      plans: [
        summary(system.id), summary(software.id), summary('ambiguous'), summary('missing'),
        { ...summary('modern-software'), hasAgsdl: false },
        { ...summary('modern-system'), hasAgsdl: true },
      ],
    });
    const plans = {
      [system.id]: JSON.stringify(system),
      [software.id]: JSON.stringify(software),
      ambiguous: JSON.stringify(system),
      'modern-software': JSON.stringify({ ...system, id: 'modern-software' }),
    };
    const readPaths: string[] = [];
    const filesByWorkspacePath = { [projectRoot]: {
      [indexPath]: index,
      ...Object.fromEntries(Object.entries(plans).map(([id, value]) => [getPlanJsonPath(branchName, id), value])),
    } };
    const beforeFiles = JSON.stringify(filesByWorkspacePath);
    if (backend === 'filesystem') {
      service = await loadArchitectPlanService({
        tauriAvailable: true, workspaceRoot: projectRoot, filesByWorkspacePath, readPaths,
      });
    } else {
      storage.setItem(indexKey, index);
      for (const [id, value] of Object.entries(plans)) {
        storage.setItem(localPlanKey(branchName, id), value);
      }
      const getItem = storage.getItem;
      spyOn(storage, 'getItem').mockImplementation((key) => {
        readPaths.push(key);
        return getItem(key);
      });
    }

    const listed = await service.listArchitectPlans(branchName);
    expect(listed.activePlanId).toBe(software.id);
    expect(listed.plans).toHaveLength(6);
    expect(listed.plans.filter((plan: ArchitectPlanSummary) => plan.hasAgsdl)
      .map((plan: ArchitectPlanSummary) => plan.id).sort())
      .toEqual(['modern-system', system.id]);
    const planPaths = readPaths.filter((path) => path.endsWith('/plan.json') || path.startsWith('macro_architect_plan:'));
    const expectedReads = ['system', 'software', 'ambiguous', 'missing'].map((id) =>
      backend === 'filesystem' ? getPlanJsonPath(branchName, id) : localPlanKey(branchName, id),
    );
    expect([...new Set(planPaths)].sort()).toEqual(expectedReads.sort());

    service.clearArchitectPlanFrontendCaches();
    const reopened = await service.getArchitectPlanActivationPayload(branchName, system.id);
    expect(reopened?.resolutionMode).toBe('full');
    expect(reopened?.plan.agsdl).toEqual(agsdl);
    if (backend === 'filesystem') {
      expect(JSON.stringify(filesByWorkspacePath)).toBe(beforeFiles);
    } else {
      expect(storage.getItem(indexKey)).toBe(index);
      for (const [id, value] of Object.entries(plans)) {
        expect(storage.getItem(localPlanKey(branchName, id))).toBe(value);
      }
    }
  });

  it('persists 0.2 design intent outside the unchanged closed source and includes metadata in size limits', async () => {
    const source = '{"contract":"agsdl-0.2.0","id":"release","agents":{},"configurations":{},"bindings":{}}';
    const design = { version: 1 as const, kind: 'blueprint' as const, purpose: 'Vérifier la release.', context: '', rules: [], requirements: [] };
    const agsdl = { source, annexes: {}, design, display: { title: 'Release' } };
    const created = await service.createArchitectPlan({ branchName, planId: 'edition-020', label: 'Release', setActive: false, agsdl });
    expect((await service.getArchitectPlan(branchName, created.id))?.agsdl).toEqual({ ...agsdl, revision: 1 });
    expect(JSON.parse(created.agsdl!.source).annotations).toBeUndefined();
    await expect(service.updateArchitectPlan({ branchName, planId: created.id, expectedAgsdlRevision: 1,
      agsdl: { ...agsdl, design: { ...design, context: 'é'.repeat(1024 * 1024) } } })).rejects.toThrow('1 MiB');
    expect((await service.getArchitectPlan(branchName, created.id))?.agsdl).toEqual({ ...agsdl, revision: 1 });
    await expect(service.createArchitectPlan({ branchName, planId: 'invalid-design', label: 'Invalid',
      agsdl: { ...agsdl, design: { ...design, rules: [{ id: '', title: 'Invalid', instructions: '' }] } } })).rejects.toThrow('design metadata');
    expect(await service.getArchitectPlan(branchName, 'invalid-design')).toBeNull();
    for (const display of [{ title: 42 }, { cards: { '/agents/checklist': { title: {} } } }]) {
      await expect(service.updateArchitectPlan({ branchName, planId: created.id, expectedAgsdlRevision: 1,
        agsdl: { ...agsdl, display: display as unknown as NonNullable<ArchitectPlanRecord['agsdl']>['display'] } })).rejects.toThrow('display metadata');
      expect((await service.getArchitectPlan(branchName, created.id))?.agsdl).toEqual({ ...agsdl, revision: 1 });
    }
  });

  it('rejects oversized initial AgSDL before creating a plan or reserving its id', async () => {
    await expect(service.createArchitectPlan({ branchName, planId: 'oversized-blueprint', label: 'Oversized', agsdl: { source: '{}', annexes: { large: 'a'.repeat(1024 * 1024) } } })).rejects.toThrow('1 MiB');
    expect(await service.getArchitectPlan(branchName, 'oversized-blueprint')).toBeNull();
    const created = await service.createArchitectPlan({ branchName, planId: 'oversized-blueprint', label: 'Retry', agsdl: { source: '{}', annexes: {} } });
    expect(created.id).toBe('oversized-blueprint');
  });

  it('creates, activates, saves and reopens an initially empty AgSDL draft', async () => {
    const empty = { source: '', annexes: {} };
    const created = await service.createArchitectPlan({ branchName, planId: 'agsdl-only', label: DEFAULT_NEW_PLAN_LABEL, agsdl: empty });
    const listed = await service.listArchitectPlans(branchName, true, true);
    expect(listed.plans.find((plan: ArchitectPlanSummary) => plan.id === created.id)?.hasAgsdl).toBe(true);
    const initial = await service.getArchitectPlanActivationPayload(branchName, created.id);
    expect(initial?.resolutionMode).toBe('full');
    expect(initial?.plan.agsdl).toEqual({ ...empty, revision: 1 });

    const source = '{ "contract":"agsdl-0.3.0", "id":"test", "agents":{} }';
    await service.updateArchitectPlan({ branchName, planId: created.id, agsdl: { source, annexes: {} }, expectedAgsdlRevision: 1 });
    const reopened = await service.getArchitectPlanActivationPayload(branchName, created.id);
    expect(reopened?.plan.agsdl).toEqual({ source, annexes: {}, revision: 2 });
  });

  it('returns a blank fast-path activation payload for an untouched new plan', async () => {
    const created = await service.createArchitectPlan({
      branchName,
      planId: '1710000001994',
      label: DEFAULT_NEW_PLAN_LABEL,
    });

    const payload = await service.getArchitectPlanActivationPayload(
      branchName,
      created.id,
    );

    expect(payload?.resolutionMode).toBe('blank_fast_path');
    expect(payload?.plan.id).toBe(created.id);
    expect(payload?.chatMessages).toHaveLength(0);
    expect(payload?.conversationId).toBeNull();
  });

});
