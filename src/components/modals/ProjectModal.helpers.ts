import { fsListDir } from '../../services/tauriIpc';
import { toServiceError } from '../../services/contracts/errors';
import { normalizeProjectPathIdentity } from '../../services/projectRegistry';
import type {
  Project,
  ProjectGroup,
} from '../../types';

export type ProjectModalSourceMode = 'new_repo' | 'existing_repo';
export type ProjectDestinationMode = 'standalone' | 'existing_group' | 'new_group';

export interface PendingProjectCreation {
  name: string;
  description: string;
  groupId: string | null;
  groupName?: string | null;
  path?: string;
}

interface BuildPendingProjectCreationOptions {
  isAttachingToExistingGroup: boolean;
  targetGroupId: string | null;
  subProjectPath: string;
  derivedSubProjectName: string;
}

/** Present the backend's exact canonical duplicate refusal without inferring a project identity. */
export const getProjectCreationErrorMessage = (
  error: unknown,
  t: (key: string, fallback: string) => string,
): string => {
  const failure = toServiceError(error);
  if (
    failure.code === 'Validation'
    && failure.message === 'A project with this folder already exists in the workspace.'
  ) {
    return t(
      'project.folderAlreadyAttachedInWorkspace',
      'This folder is already attached to a project in this workspace.',
    );
  }
  return failure.message || t('project.saveFailed', 'Failed to save project');
};

export const normalizeProjectPath = normalizeProjectPathIdentity;

export const inferProjectNameFromPath = (value: string): string => {
  const parts = value.trim().replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
};

export const slugifyProjectFolderName = (value: string): string => {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return slug || 'repo';
};

export const isValidProjectFolderName = (value: string): boolean => {
  const trimmed = value.trim();
  return Boolean(trimmed) && !trimmed.includes('/') && !trimmed.includes('\\') && trimmed !== '.' && trimmed !== '..';
};

export const joinProjectPath = (parentPath: string, folderName: string): string => {
  const trimmedParentPath = parentPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const trimmedFolderName = folderName.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmedParentPath || !trimmedFolderName) {
    return '';
  }
  return `${trimmedParentPath}/${trimmedFolderName}`;
};

export const findProjectByPath = (
  projectGroups: ProjectGroup[],
  requestedPath: string,
  standaloneProjects: Project[] = []
): Project | null => {
  const normalizedRequestedPath = normalizeProjectPath(requestedPath);
  if (!normalizedRequestedPath) {
    return null;
  }

  for (const project of standaloneProjects) {
    if (normalizeProjectPath(project.path) === normalizedRequestedPath) {
      return project;
    }
  }

  for (const group of projectGroups) {
    const project = group.projects.find(
      (candidate) => normalizeProjectPath(candidate.path) === normalizedRequestedPath
    );
    if (project) {
      return project;
    }
  }

  return null;
};

export const hasDuplicateSubProjectName = (
  group: ProjectGroup | null,
  subProjectName: string
): boolean => {
  const normalizedName = subProjectName.trim().toLowerCase();
  if (!group || !normalizedName) {
    return false;
  }

  return group.projects.some(
    (project) => project.name.trim().toLowerCase() === normalizedName
  );
};

export const buildPendingProjectCreation = ({
  isAttachingToExistingGroup,
  targetGroupId,
  subProjectPath,
  derivedSubProjectName,
}: BuildPendingProjectCreationOptions): PendingProjectCreation => {
  const trimmedSubProjectPath = subProjectPath.trim();

  return {
    name: derivedSubProjectName,
    description: '',
    groupId: isAttachingToExistingGroup ? targetGroupId : null,
    groupName: null,
    path: trimmedSubProjectPath || undefined,
  };
};

/** Check a user-selected folder, including folders outside the current workspace. */
export const validateExistingProjectDirectory = async (path: string): Promise<void> => {
  await fsListDir({ path, workspacePath: path, allowOutsideWorkspace: true, recursive: true, maxDepth: 0 });
};
