import type { AppMode, Conversation, Project, ProjectGroup, ProjectMount } from '../types';
import { buildProjectMounts } from './projectMounts';
import {
  getFocusedProjectForGroup,
  getGlobalProjectById,
  getProjectGroupByProjectId,
} from './globalProjects';
import { resolveProjectExecutionMode } from './projectExecutionMode';

export interface ResolveProjectExecutionContextInput {
  mode: AppMode;
  projects: Project[];
  projectGroups?: ProjectGroup[];
  conversations?: Conversation[];
  conversationId?: string | null;
  selectedGroupId?: string | null;
  selectedProjectId?: string | null;
}

export interface ProjectExecutionContext {
  groupId: string | null;
  groupName: string | null;
  projectIds: string[];
  actionableProjectIds: string[];
  contextProjectIds: string[];
  projectMounts: ProjectMount[];
  focusedProjectId: string | null;
  virtualRootEnabled: boolean;
  workspacePathsByProjectId: Record<string, string>;
  defaultWorkspacePath: string | null;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  branchName: string | null;
  workspacePath: string | null;
}

const cleanString = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const uniqueStrings = (values: Array<string | null | undefined>): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  values.forEach((value) => {
    const normalized = cleanString(value);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    result.push(normalized);
  });
  return result;
};

/** Chat scope is durable conversation state: the project selected elsewhere
 * never retargets a conversation. */
export const resolveProjectExecutionContext = (
  input: ResolveProjectExecutionContextInput
): ProjectExecutionContext => {
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  const projectGroups = input.projectGroups || [];
  const conversationId = cleanString(input.conversationId);
  const conversation = conversationId
    ? (input.conversations || []).find((candidate) => candidate.id === conversationId) || null
    : null;

  // A former Operate task owned worktrees that no longer resolve to a project.
  const taskId = cleanString(conversation?.task_id);
  const known = (projectId: string | null) => (projectId && projectById.has(projectId) ? projectId : null);
  const selectedProjectId = input.mode === 'Chat' ? null : known(cleanString(input.selectedProjectId));
  const selectedGroupId = input.mode === 'Chat' ? null : cleanString(input.selectedGroupId);
  const conversationProjectId = known(cleanString(conversation?.project_id));

  const groupId =
    cleanString(conversation?.group_id) ||
    selectedGroupId ||
    getProjectGroupByProjectId(projectGroups, conversationProjectId)?.id ||
    getProjectGroupByProjectId(projectGroups, selectedProjectId)?.id ||
    null;
  const globalProject = getGlobalProjectById(projectGroups, groupId);
  const candidateFocusedProjectId =
    selectedProjectId ||
    conversationProjectId ||
    (groupId ? getFocusedProjectForGroup(projectGroups, groupId, null)?.id : null) ||
    null;
  const projectIds = taskId ? [] : uniqueStrings([
    ...(globalProject?.subProjectIds || []),
    conversationProjectId,
    candidateFocusedProjectId,
  ]);
  const focusedProjectId = candidateFocusedProjectId && projectIds.includes(candidateFocusedProjectId)
    ? candidateFocusedProjectId
    : projectIds[0] || null;

  const resolutions = new Map(projectIds.map((projectId) => [
    projectId, resolveProjectExecutionMode({ project: projectById.get(projectId) }),
  ]));
  const isActionable = (projectId: string) => {
    const mode = resolutions.get(projectId)?.mode;
    return mode === 'git' || mode === 'direct';
  };

  const projectId = taskId ? null : conversationProjectId || focusedProjectId;
  const project = projectId ? projectById.get(projectId) || null : null;
  const workspacePathsByProjectId = Object.fromEntries(projectIds.flatMap((id) => {
    const path = cleanString(projectById.get(id)?.path);
    return path ? [[id, path]] : [];
  }));
  const defaultWorkspacePath = taskId ? null :
    (projectId ? workspacePathsByProjectId[projectId] : null) ||
    Object.values(workspacePathsByProjectId)[0] ||
    null;

  const groupMounts = buildProjectMounts({ projectGroups, groupId, projectIds, workspacePathsByProjectId });
  const mounts = groupMounts.length > 0 ? groupMounts : projectIds.flatMap<ProjectMount>((id) => {
    const scopedProject = projectById.get(id);
    return scopedProject ? [{
      projectId: scopedProject.id,
      groupId: getProjectGroupByProjectId(projectGroups, scopedProject.id)?.id || null,
      mountName: scopedProject.mountName,
      displayName: scopedProject.name,
      workspacePath: workspacePathsByProjectId[id] || null,
      isReadOnly: Boolean(scopedProject.isReadOnly),
    }] : [];
  });

  return {
    groupId,
    groupName: cleanString(globalProject?.name),
    projectIds,
    actionableProjectIds: projectIds.filter(isActionable),
    contextProjectIds: projectIds.filter((id) => !isActionable(id)),
    projectMounts: (taskId ? [] : mounts).map((mount) => {
      const resolution = resolutions.get(mount.projectId) ??
        resolveProjectExecutionMode({ project: projectById.get(mount.projectId) });
      return {
        ...mount,
        isReadOnly: mount.isReadOnly || (resolution.mode !== 'git' && resolution.mode !== 'direct'),
        executionMode: resolution.mode,
        executionModeReason: resolution.reason,
      };
    }),
    focusedProjectId,
    virtualRootEnabled: Boolean(groupId && mounts.length > 0),
    workspacePathsByProjectId,
    defaultWorkspacePath,
    projectId,
    projectName: cleanString(project?.name),
    taskId,
    branchName: null,
    workspacePath: defaultWorkspacePath,
  };
};
