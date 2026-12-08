import { describe, expect, it } from 'bun:test';
import {
  getTaskProjectCommand,
  loadTaskProjectCommandRegistry,
  normalizeTaskProjectCommandPath,
  resolveTaskProjectCommandRegistry,
} from './taskProjectCommands';
import type { ConfigSnapshot } from '../types/generated/config';

const configSnapshot = (): ConfigSnapshot => ({
  schemaVersion: 1,
  effective: {
    tools: {
      projectCommands: {
        'C:/dev/api': {
          projectId: 'api',
          projectName: 'API global stale',
          projectPath: 'C:/dev/api',
          command: 'global command',
          openTerminalOnRun: true,
          updatedAt: '2026-03-24T00:00:00.000Z',
        },
        'C:/dev/worker': {
          projectId: 'worker',
          projectName: 'Worker',
          projectPath: 'C:/dev/worker',
          command: 'bun test:worker',
          worktreeSetupCommand: '',
          openTerminalOnRun: false,
          updatedAt: '2026-03-24T00:00:00.000Z',
        },
      },
    },
  },
  projectEffective: {
    api: {
      tools: {
        projectCommands: {
          'C:/dev/api': {
            projectId: 'api',
            projectName: 'API',
            projectPath: 'C:/dev/api',
            command: 'bun test:api',
            openTerminalOnRun: true,
            updatedAt: '2026-03-24T00:00:00.000Z',
          },
          'C:/dev/web': {
            projectId: 'web',
            projectName: 'Web',
            projectPath: 'C:/dev/web',
            command: 'bun test:web',
            openTerminalOnRun: true,
            updatedAt: '2026-03-24T00:00:00.000Z',
          },
        },
      },
    },
  },
  documents: [],
  provenance: [],
  diagnostics: [],
  pendingRestartPaths: [],
});

describe('taskProjectCommands', () => {
  it('normalizes project paths with forward slashes and no trailing slash', () => {
    expect(normalizeTaskProjectCommandPath('C:\\dev\\api\\')).toBe('C:/dev/api');
  });

  it('reads setup-only commands using normalized project paths', () => {
    const snapshot = configSnapshot();
    const tools = snapshot.projectEffective.api.tools as {
      projectCommands: Record<string, unknown>;
    };
    tools.projectCommands['C:/dev/api'] = {
      projectId: 'api',
      projectName: 'API',
      projectPath: 'C:/dev/api/',
      worktreeSetupCommand: ' bun install ',
    };

    const registry = resolveTaskProjectCommandRegistry(snapshot, ['api']);
    expect(getTaskProjectCommand(registry, 'C:/dev/api/')).toMatchObject({
      command: '',
      worktreeSetupCommand: 'bun install',
      openTerminalOnRun: true,
    });
  });

  it('resolves commands from the requested project effective snapshot only', () => {
    const registry = resolveTaskProjectCommandRegistry(configSnapshot(), ['api']);

    expect(getTaskProjectCommand(registry, 'C:/dev/api')?.command).toBe('bun test:api');
    expect(getTaskProjectCommand(registry, 'C:/dev/web')).toBeNull();
  });

  it('requests an explicit normalized project scope from the snapshot loader', async () => {
    const requestedScopes: string[][] = [];
    const registry = await loadTaskProjectCommandRegistry(
      [' api ', 'api'],
      async (projectIds) => {
        requestedScopes.push(projectIds);
        return configSnapshot();
      },
    );

    expect(requestedScopes).toEqual([['api']]);
    expect(getTaskProjectCommand(registry, 'C:/dev/api')?.command).toBe('bun test:api');
  });
});
