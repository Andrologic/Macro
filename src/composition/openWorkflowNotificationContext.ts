import i18n from '../i18n';
import { isOperateWorkspace } from '../services/operateWorkspace';
import { useAppStore } from '../stores/useAppStore';
import { useChatStore } from '../stores/useChatStore';
import type { WorkflowNotificationNavigation } from '../services/workflowNotificationNavigation';

export const openWorkflowNotificationContext = async (
  navigation: WorkflowNotificationNavigation,
): Promise<void> => {
  const appState = useAppStore.getState();
  if (navigation.kind === 'run') {
    const { useOperateInboxStore, openOperateRun } = await import('../stores/useOperateInboxStore');
    const { operateRunKey } = await import('../services/operateInboxModel');
    const run = useOperateInboxStore.getState().runs.find(item => operateRunKey(item) === navigation.runKey);
    if (!run || run.stale) throw new Error(i18n.t('common.loading', 'Loading...'));
    appState.setMode('Implement');
    openOperateRun(run, navigation.requestId, navigation.instanceId);
    return;
  }
  const chatState = useChatStore.getState();
  if (chatState.hydrationStatus === 'idle' || chatState.hydrationStatus === 'hydrating') {
    throw new Error(i18n.t('common.loading', 'Loading...'));
  }

  const conversation = chatState.conversations.find((candidate) => candidate.id === navigation.conversationId);
  if (!conversation || isOperateWorkspace(conversation.scope_mode)) return;
  if (conversation.scope_mode === 'Architect') {
    if (!await appState.openBlueprintConversation(conversation.id)) {
      throw new Error(i18n.t('common.retry', 'Retry'));
    }
    return;
  }
  appState.setMode('Chat');
  await chatState.ensureConversationForCurrentMode();
  if (!await chatState.selectConversation(conversation.id)) {
    throw new Error(i18n.t('common.retry', 'Retry'));
  }
};
