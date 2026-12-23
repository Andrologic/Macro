import { describe, expect, it } from 'bun:test';
import {
  getFocusedProjectIdForGroup,
  getScopedProjectIds,
  resolveExplicitProjectIdForGroup,
} from './globalProjects';

const makeProject = (id: string, path: string, name = id) => ({
  id,
  name,
  mountName: id,
  path,
  created_at: '2026-03-14T00:00:00.000Z',
  status: 'active' as const,
  metadata: {
    description: '',
    tags: [],
    team_members: [],
    api_contracts: [],
    dependencies: [],
  },
});

const projectGroups = [
  {
    id: 'group-main',
    name: 'Main',
    isOpen: true,
    projects: [
      makeProject('project-web', 'C:/dev/app/web', 'Web'),
      makeProject('project-api', 'C:/dev/app/api', 'API'),
    ],
  },
];

describe('globalProjects', () => {

  it('keeps the explicit group scope unfocused when no project was chosen', () => {
    expect(resolveExplicitProjectIdForGroup(projectGroups, 'group-main', null)).toBeNull();
  });

  it('still falls back to the first project when a view needs a concrete focus', () => {
    expect(getFocusedProjectIdForGroup(projectGroups, 'group-main', null)).toBe('project-web');
  });

  it('scopes a standalone project without a group to only that project', () => {
    expect(
      getScopedProjectIds(
        {
          standaloneProjects: [makeProject('project-solo', 'C:/dev/app/solo', 'Solo')],
          projectGroups,
        },
        null,
        'project-solo'
      )
    ).toEqual(['project-solo']);
  });
});
