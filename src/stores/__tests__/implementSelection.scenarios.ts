import { describe, expect, it } from 'bun:test';
import type { UseChatStoreScenarioContext } from '../useChatStore.test';

export const registerImplementSelectionScenarios = (
  context: UseChatStoreScenarioContext,
) => {
  const {
    appState,
    loadChatStore,
  } = context;

  describe('useChatStore Implement selection and manual features', () => {
    it('keeps new chat conversations detached from task and project context', async () => {
      appState.mode = 'Chat';
      appState.selectedGroupId = 'group-1';
      appState.selectedProjectId = 'project-1';

      const { useChatStore } = await loadChatStore();
      useChatStore.setState({
        conversations: [],
        messages: [],
        selectedConversationId: null,
        selectedConversationIdsByMode: {},
        isLoading: false,
        isStreaming: false,
        lastError: null,
        abortController: null,
        messageImagesByMessageId: {},
        composerContextRefs: [],
      });

      const conversation = await useChatStore.getState().createConversation(
        'New Conversation',
        null,
        'project-1',
        'group-1'
      );

      expect(conversation.task_id).toBeNull();
      expect(conversation.project_id).toBeNull();
      expect(conversation.group_id).toBeNull();
      expect(useChatStore.getState().selectedConversationIdsByMode.Chat).toBe(conversation.id);
    });

  });
};
