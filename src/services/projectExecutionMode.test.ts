import { describe, expect, it } from 'bun:test';
import type { Project } from '../types';
import { resolveProjectExecutionMode } from './projectExecutionMode';

const project = (overrides: Partial<Project> = {}): Project => ({
  id: 'project-1',
  name: 'Project',
  mountName: 'project',
  path: 'C:/work/project',
  created_at: '2026-08-28T00:00:00.000Z',
  status: 'active',
  gitSetupState: 'ready',
  directEdit: false,
  isReadOnly: false,
  metadata: { description: '', tags: [], team_members: [], api_contracts: [], dependencies: [] },
  ...overrides,
});

describe('resolveProjectExecutionMode', () => {
  it.each([
    ['git', project(), 'git'],
    ['direct', project({ gitSetupState: 'not_git', directEdit: true }), 'direct'],
    ['blocked', project({ gitSetupState: 'not_git', directEdit: false, isReadOnly: true }), 'blocked'],
    ['invalid', project({ gitSetupState: undefined }), 'invalid'],
  ] as const)('resolves %s projects', (_label, inputProject, expected) => {
    expect(resolveProjectExecutionMode({ project: inputProject }).mode).toBe(expected);
  });

  it('rejects a Git project whose persisted path is empty', () => {
    expect(resolveProjectExecutionMode({
      project: project({ path: '   ', gitSetupState: 'ready' }),
    })).toMatchObject({
      mode: 'invalid',
      reason: 'git_target_without_repository',
    });
  });
});
