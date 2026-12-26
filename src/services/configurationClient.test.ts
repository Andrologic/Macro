import { afterEach, describe, expect, it, mock } from 'bun:test';
import type { ConfigSnapshot } from '../types/generated/config';
import { setRemoteApprovalToken, setRemoteAuthToken } from './providers/remoteAuthToken';
import { remoteRequest } from './providers/remoteHttp';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../test-utils/tauriRuntime';
import {
  applyScopedToolRestrictions,
  configurationApplyPatch,
  configurationAcceptPendingChange,
  configurationRejectPendingChange,
  loadScopedTurnConfiguration,
  resolveScopedModelSelection,
  resolveScopedTurnConfiguration,
} from './configurationClient';

describe('remote sensitive configuration decisions', () => {
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.VITE_REMOTE_API_BASE_URL;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalBaseUrl === undefined) delete process.env.VITE_REMOTE_API_BASE_URL;
    else process.env.VITE_REMOTE_API_BASE_URL = originalBaseUrl;
    setRemoteAuthToken(null);
    setRemoteApprovalToken(null);
    removeTauriRuntimeMock();
  });

  it('sends the approval bearer for accept and reject, never the agent bearer', async () => {
    process.env.VITE_REMOTE_API_BASE_URL = 'http://127.0.0.1:8787';
    setRemoteAuthToken('agent-secret');
    setRemoteApprovalToken('approval-secret');
    const calls: RequestInit[] = [];
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    await configurationAcceptPendingChange('pending-1');
    await expect(configurationRejectPendingChange({
      id: 'pending-2',
      restoreApproved: false,
    })).rejects.toMatchObject({ code: 'REMOTE_APPROVAL_REQUIRED' });
    setRemoteApprovalToken('approval-secret');
    await configurationRejectPendingChange({ id: 'pending-2', restoreApproved: false });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect((call.headers as Record<string, string>).Authorization).toBe('Bearer approval-secret');
    }
  });

  it('never substitutes the agent bearer when approval is missing', async () => {
    process.env.VITE_REMOTE_API_BASE_URL = 'http://127.0.0.1:8787';
    setRemoteAuthToken('agent-secret');
    const fetchMock = mock(async () => new Response('{}'));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(configurationAcceptPendingChange('pending-1')).rejects.toMatchObject({
      code: 'REMOTE_APPROVAL_REQUIRED',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not attach the approval bearer to an ordinary route', async () => {
    process.env.VITE_REMOTE_API_BASE_URL = 'http://127.0.0.1:8787';
    setRemoteApprovalToken('approval-secret');
    const fetchMock = mock(async () => new Response('{}'));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(remoteRequest('/health', { authKind: 'approval' })).rejects.toMatchObject({
      code: 'REMOTE_APPROVAL_SCOPE',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

const snapshot = (effective: ConfigSnapshot['effective']): ConfigSnapshot => ({
  schemaVersion: 1,
  effective,
  projectEffective: {},
  documents: [],
  provenance: [],
  diagnostics: [],
  pendingRestartPaths: [],
});

describe('scoped turn configuration', () => {
  it('resolves Chat and Architect independently and scopes private destinations to the same Chat', async () => {
    installTauriRuntimeMock(async (command, args) => {
      if (command === 'config_get_snapshot') {
        return snapshot({ tools: { riskLevel: args?.conversationId === 'author' ? 'strict' : 'yolo' } });
      }
      if (command === 'secret_request_storable_refs') return args?.conversationId === 'chat' ? ['fixture'] : [];
      throw new Error(command);
    });
    const [chat, author] = await Promise.all([
      loadScopedTurnConfiguration({ mode: 'Chat', conversationId: 'chat', projectIds: [] }),
      loadScopedTurnConfiguration({ mode: 'Architect', conversationId: 'author', projectIds: [] }),
    ]);
    expect(chat).toMatchObject({ riskLevel: 'yolo', storableSecretRefs: ['fixture'] });
    expect(author?.riskLevel).toBe('strict');
    expect(author?.storableSecretRefs).toBeUndefined();
  });

  afterEach(() => removeTauriRuntimeMock());

  it('removes a tool disabled by the effective project configuration', () => {
    const config = resolveScopedTurnConfiguration(
      snapshot({
        tools: {
          riskLevel: 'strict',
          builtIn: { terminal_run: false },
          modes: { Implement: { git_commit: false } },
        },
        agents: { maxTurns: 8 },
      }),
      {
        projectIds: ['project-web'],
        focusProjectId: 'project-web',
        mode: 'Implement',
      },
    );

    expect(
      applyScopedToolRestrictions(
        ['read', 'terminal_run', 'git_commit'],
        config,
      ),
    ).toEqual(['read']);
    expect(config.riskLevel).toBe('strict');
    expect(config.maxTurns).toBe(8);
  });

  it('keeps simultaneous project scopes independent', async () => {
    const resolveForProject = async (
      projectId: string,
      disabledToolId: string,
    ) => {
      await Promise.resolve();
      const config = resolveScopedTurnConfiguration(
        snapshot({
          tools: {
            riskLevel: projectId === 'project-a' ? 'strict' : 'balanced',
            builtIn: { [disabledToolId]: false },
            modes: {},
          },
          agents: {},
        }),
        { projectIds: [projectId], focusProjectId: projectId, mode: 'Implement' },
      );
      return {
        config,
        tools: applyScopedToolRestrictions(['read', 'write'], config),
      };
    };

    const [projectA, projectB] = await Promise.all([
      resolveForProject('project-a', 'write'),
      resolveForProject('project-b', 'read'),
    ]);

    expect(projectA.config.projectIds).toEqual(['project-a']);
    expect(projectA.config.focusProjectId).toBe('project-a');
    expect(projectA.config.riskLevel).toBe('strict');
    expect(projectA.tools).toEqual(['read']);
    expect(projectB.config.projectIds).toEqual(['project-b']);
    expect(projectB.config.focusProjectId).toBe('project-b');
    expect(projectB.config.riskLevel).toBe('automatic');
    expect(projectB.tools).toEqual(['write']);
  });

  it('loads each concurrent turn with its own explicit project scope', async () => {
    const requestedScopes: string[][] = [];
    const load = async (projectIds: string[]) => {
      requestedScopes.push(projectIds);
      await Promise.resolve();
      const projectId = projectIds[0];
      return snapshot({
        tools: {
          riskLevel: projectId === 'project-a' ? 'strict' : 'balanced',
          builtIn: { [projectId === 'project-a' ? 'write' : 'read']: false },
          modes: {},
        },
        agents: {},
      });
    };

    const [projectA, projectB] = await Promise.all([
      loadScopedTurnConfiguration(
        { projectIds: ['project-a'], focusProjectId: 'project-a', mode: 'Implement' },
        load,
      ),
      loadScopedTurnConfiguration(
        { projectIds: ['project-b'], focusProjectId: 'project-b', mode: 'Implement' },
        load,
      ),
    ]);

    expect(requestedScopes).toEqual([['project-a'], ['project-b']]);
    expect(applyScopedToolRestrictions(['read', 'write'], projectA)).toEqual(['read']);
    expect(applyScopedToolRestrictions(['read', 'write'], projectB)).toEqual(['write']);
  });

  it('uses a focused project model only when the focus is unambiguous', () => {
    const input = snapshot({
      agents: {
        models: {
          chat: { providerId: 'global-provider', modelId: 'global-model' },
        },
      },
      tools: { modes: {} },
    });
    input.projectEffective = {
      'project-a': {
        agents: {
          models: {
            chat: {
              providerId: 'project-provider',
              modelId: 'project-model',
              reasoningEffort: 'high',
            },
          },
        },
      },
      'project-b': { agents: { models: {} } },
    };

    const focused = resolveScopedTurnConfiguration(input, {
      projectIds: ['project-a', 'project-b'],
      focusProjectId: 'project-a',
      mode: 'Chat',
    });
    expect(resolveScopedModelSelection(focused, ['chat'])).toEqual({
      providerId: 'project-provider',
      modelId: 'project-model',
      reasoningEffort: 'high',
    });

    const ambiguous = resolveScopedTurnConfiguration(input, {
      projectIds: ['project-a', 'project-b'],
      focusProjectId: null,
      mode: 'Chat',
    });
    expect(resolveScopedModelSelection(ambiguous, ['chat'])).toEqual({
      providerId: 'global-provider',
      modelId: 'global-model',
      reasoningEffort: null,
    });
  });

  it('preserves safe provider-defined reasoning efforts', () => {
    const input = snapshot({
      agents: {
        models: {
          chat: {
            providerId: 'provider',
            modelId: 'future-model',
            reasoningEffort: 'provider_custom',
          },
          architect: {
            providerId: 'provider',
            modelId: 'gpt-5.6',
            reasoningEffort: 'max',
          },
        },
      },
      tools: { modes: {} },
    });

    const config = resolveScopedTurnConfiguration(input, {
      projectIds: [],
      focusProjectId: null,
      mode: 'Chat',
    });
    expect(config.models.chat.reasoningEffort).toBe('provider_custom');
    expect(config.models.architect.reasoningEffort).toBe('max');
  });

  it('uses the effective focused-project MCP servers and keeps global disables restrictive', () => {
    const input = snapshot({
      agents: {},
      tools: {
        modes: {},
        mcpServers: {
          github: { enabled: true, transport: { type: 'stdio', command: 'global-github' } },
          linear: { enabled: false },
        },
      },
    });
    input.projectEffective = {
      'project-a': {
        tools: {
          mcpServers: {
            github: { enabled: true, transport: { type: 'stdio', command: 'global-github' } },
            linear: { enabled: true },
            projectOnly: { enabled: true, transport: { type: 'stdio', command: 'project-tool' } },
          },
        },
      },
    };

    const config = resolveScopedTurnConfiguration(input, {
      projectIds: ['project-a'],
      focusProjectId: 'project-a',
      mode: 'Chat',
    });

    expect(config.allowedMcpServerIds).toEqual(['github', 'projectOnly']);
    expect(config.mcpServers.projectOnly).toMatchObject({
      transport: { command: 'project-tool' },
    });
  });

  it('intersects MCP servers across every project and fails closed for a missing project snapshot', () => {
    const input = snapshot({
      agents: {},
      tools: {
        modes: {},
        mcpServers: {
          github: { enabled: true },
          linear: { enabled: true },
        },
      },
    });
    input.projectEffective = {
      'project-a': {
        tools: { mcpServers: { github: { enabled: true }, linear: { enabled: true } } },
      },
      'project-b': {
        tools: { mcpServers: { github: { enabled: true }, linear: { enabled: false } } },
      },
    };

    const shared = resolveScopedTurnConfiguration(input, {
      projectIds: ['project-a', 'project-b'],
      focusProjectId: 'project-a',
      mode: 'Chat',
    });
    const incomplete = resolveScopedTurnConfiguration(input, {
      projectIds: ['project-a', 'project-missing'],
      focusProjectId: null,
      mode: 'Chat',
    });

    expect(shared.allowedMcpServerIds).toEqual(['github']);
    expect(incomplete.allowedMcpServerIds).toEqual([]);
  });

  it('routes agent and interface patches through distinct trusted IPC commands', async () => {
    const invoke = installTauriRuntimeMock(mock(async () => ({
      status: 'applied',
      document: {
        kind: 'settings',
        scope: { type: 'user' },
        value: {},
        etag: 'sha256:next',
        readOnly: false,
        invalid: false,
        filePath: 'settings.json',
        diagnostics: [],
      },
      pendingChange: null,
      restartRequired: false,
    })));
    const base = {
      kind: 'settings' as const,
      scope: { type: 'user' as const },
      expectedEtag: 'sha256:current',
      patch: [{ op: 'add', path: '/language', value: 'fr' }],
    };

    await configurationApplyPatch({ ...base, source: 'agent' });
    await configurationApplyPatch({ ...base, source: 'userInterface' });

    const commands = (invoke as unknown as {
      mock: { calls: Array<[string, unknown?]> };
    }).mock.calls.map(([command]) => command);
    expect(commands).toEqual([
      'config_patch',
      'config_apply_patch',
    ]);
  });
});

describe('Pilot configuration observation', () => {
  afterEach(() => removeTauriRuntimeMock());
});
