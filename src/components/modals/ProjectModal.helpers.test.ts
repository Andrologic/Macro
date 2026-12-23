import { describe, expect, it } from 'bun:test';
import type {
  Project,
  ProjectGroup,
} from '../../types';
import {
  buildPendingProjectCreation,
  findProjectByPath,
  getProjectCreationErrorMessage,
  hasDuplicateSubProjectName,
  inferProjectNameFromPath,
  isValidProjectFolderName,
  joinProjectPath,
  normalizeProjectPath,
  slugifyProjectFolderName,
} from './ProjectModal.helpers';

const buildProject = (overrides: Partial<Project>): Project => ({
  id: 'project-id',
  name: 'Existing Project',
  mountName: 'existing-project',
  path: 'C:/work/existing',
  created_at: '2026-04-13T12:00:00.000Z',
  status: 'active',
  metadata: {
    description: '',
    tags: [],
    team_members: [],
    api_contracts: [],
    dependencies: [],
  },
  ...overrides,
});

const buildProjectGroup = (overrides: Partial<ProjectGroup>): ProjectGroup => ({
  id: 'group-id',
  name: 'Group',
  isOpen: true,
  projects: [],
  ...overrides,
});

describe('ProjectModal helpers', () => {
  it('translates only the exact typed canonical project duplicate refusal', () => {
    const message = 'A project with this folder already exists in the workspace.';
    const translate = (_key: string, fallback: string) => fallback;
    const duplicate = Object.freeze({ code: 'Validation', message });
    expect(getProjectCreationErrorMessage(duplicate, translate))
      .toBe('This folder is already attached to a project in this workspace.');
    expect(getProjectCreationErrorMessage({ code: 'Validation', 0: message }, translate))
      .toBe('This folder is already attached to a project in this workspace.');
    for (const failure of [
      { code: 'Validation', message: 'Unknown project group id: group-123' },
      { code: 'Git', message },
      { code: 'FilesystemPermissionDenied', message },
      { code: 'Validation', message: `${message} Retry later.` },
      { code: 'Validation', message: message.toLowerCase() },
    ]) {
      expect(getProjectCreationErrorMessage(failure, translate)).toBe(failure.message);
    }
    expect(getProjectCreationErrorMessage(message, translate)).toBe(message);
    expect(getProjectCreationErrorMessage(new Error(message), translate)).toBe(message);
  });

  it('preserves Unix and WSL Linux path case while matching Windows path case', () => {
    expect(normalizeProjectPath('/synthetic/App')).not.toBe(normalizeProjectPath('/synthetic/app'));
    expect(normalizeProjectPath('//wsl$/Ubuntu/home/App')).not.toBe(normalizeProjectPath('//wsl$/Ubuntu/home/app'));
    expect(normalizeProjectPath('//wsl$/Ubuntu/home/App')).toBe(normalizeProjectPath('//WSL.LOCALHOST/ubuntu/home/App'));
    expect(normalizeProjectPath('C:/App')).toBe(normalizeProjectPath('c:/app'));
  });

  it('normalizes paths and infers names from Windows or POSIX paths', () => {
    expect(normalizeProjectPath(' C:\\Work\\App\\\\ ')).toBe('c:/work/app');
    expect(inferProjectNameFromPath('C:\\Work\\App\\')).toBe('App');
    expect(inferProjectNameFromPath('/repos/macro/api')).toBe('api');
    expect(slugifyProjectFolderName('Backend API')).toBe('backend-api');
    expect(joinProjectPath('C:\\Work\\Suite\\', 'backend-api')).toBe('C:/Work/Suite/backend-api');
    expect(isValidProjectFolderName('backend-api')).toBe(true);
    expect(isValidProjectFolderName('../backend')).toBe(false);
  });

  it('finds duplicate paths and names case-insensitively', () => {
    const group = buildProjectGroup({
      projects: [
        buildProject({
          id: 'api',
          name: 'API',
          path: 'C:/Work/Suite/API',
        }),
      ],
    });

    expect(findProjectByPath([group], 'c:/work/suite/api/')).toEqual(group.projects[0]);
    expect(hasDuplicateSubProjectName(group, ' api ')).toBe(true);
    expect(hasDuplicateSubProjectName(group, 'web')).toBe(false);
  });

  it('builds project creation payloads for new and existing groups', () => {
    expect(
      buildPendingProjectCreation({
        isAttachingToExistingGroup: false,
        targetGroupId: null,
        subProjectPath: ' C:/work/app ',
        derivedSubProjectName: 'app',
      })
    ).toEqual({
      name: 'app',
      description: '',
      groupId: null,
      groupName: null,
      path: 'C:/work/app',
    });

    expect(
      buildPendingProjectCreation({
        isAttachingToExistingGroup: true,
        targetGroupId: 'group-id',
        subProjectPath: '',
        derivedSubProjectName: 'api',
      })
    ).toEqual({
      name: 'api',
      description: '',
      groupId: 'group-id',
      groupName: null,
      path: undefined,
    });
  });
});
