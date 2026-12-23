import i18n from '../i18n';
import { isOperateWorkspace } from './operateWorkspace';
import { useAppStore } from '../stores/useAppStore';
import { useChatStore } from '../stores/useChatStore';
import type { WorkflowNotificationNavigation } from './workflowNotificationNavigation';

export const openWorkflowNotificationContext = async (
  navigation: WorkflowNotificationNavigation,
): Promise<void> => {
  const appState = useAppStore.getState();
  const chatState = useChatStore.getState();
  if (chatState.hydrationStatus === 'idle' || chatState.hydrationStatus === 'hydrating') {
    throw new Error(i18n.t('common.loading', 'Loading...'));
  }

  const conversation = chatState.conversations.find((candidate) => candidate.id === navigation.conversationId);
  if (!conversation || isOperateWorkspace(conversation.scope_mode)) return;
  if (conversation.scope_mode === 'Architect') {
    await appState.openBlueprintConversation(conversation.id);
    return;
  }
  appState.setMode('Chat');
  await chatState.ensureConversationForCurrentMode();
  if (!await chatState.selectConversation(conversation.id)) {
    await chatState.ensureConversationForCurrentMode();
  }
};
