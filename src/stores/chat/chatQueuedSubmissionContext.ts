import i18n from '../../i18n';
import type { Conversation } from '../../types';
import type { useAppStore } from '../useAppStore';
import { resolveProjectExecutionContext, type ProjectExecutionContext } from '../../services/projectExecutionContext';
import type { QueuedSubmission } from './chatQueuedSubmissions';

export async function revalidateQueuedExecutionContext(entry: QueuedSubmission, ports: {
  app: () => ReturnType<typeof useAppStore.getState>;
  conversations: () => Conversation[];
}): Promise<ProjectExecutionContext> {
  const captured = entry.intent.executionContext;
  const app = ports.app();
  const current = resolveProjectExecutionContext({
    mode: entry.intent.mode,
    projects: [...(app.standaloneProjects ?? []), ...app.projectGroups.flatMap(group => group.projects)],
    projectGroups: app.projectGroups,
    conversations: ports.conversations(),
    conversationId: entry.input.conversationId,
    selectedGroupId: captured.groupId,
    selectedProjectId: captured.focusedProjectId,
  });
  // A changed target requires the user to resolve the queued intent, never a
  // silent switch to a different repository. Access modes come from live state.
  if (current.taskId !== captured.taskId ||
    JSON.stringify([...current.projectIds].sort()) !== JSON.stringify([...captured.projectIds].sort()) ||
    captured.projectIds.some(id => current.workspacePathsByProjectId[id] !== captured.workspacePathsByProjectId[id])) {
    throw new Error(i18n.t('chat.queueContextChanged', 'The queued message target has changed. Restore its original context before retrying.'));
  }
  return { ...current, branchName: captured.branchName };
}
