import { describe, expect, it } from 'bun:test';
import type { UseChatStoreScenarioContext } from '../useChatStore.test';

export const registerArchitectLifecycleScenarios = (
  context: UseChatStoreScenarioContext,
) => {
  const {
    appSettingValues,
    createChatMessageRecord,
    createChatSnapshotConversation,
    dbRestoreConversationReplayMock,
    deleteConversationMock,
    loadChatStore,
  } = context;

  describe('useChatStore Architect lifecycle', () => {

    it('keeps a conversation hidden while a task-deletion saga is pending at bootstrap', async () => {
      context.tauriAvailable = true;
      appSettingValues.set(
        'pendingLinkedTaskDeletions:v1',
        JSON.stringify([{
          taskId: 'task-pending-cleanup',
          conversationId: 'conversation-pending-cleanup',
          phase: 'task_deleted',
          createdAt: '2026-08-12T00:00:00.000Z',
          updatedAt: '2026-08-12T00:00:00.000Z',
        }]),
      );
      context.chatSnapshotConversations = [
        createChatSnapshotConversation('conversation-pending-cleanup', {
          message_count: 1,
        }),
        createChatSnapshotConversation('conversation-visible', {
          message_count: 1,
        }),
      ];
      context.chatSnapshotMessages = [
        createChatMessageRecord({
          id: 'message-pending-cleanup',
          conversation_id: 'conversation-pending-cleanup',
        }),
        createChatMessageRecord({
          id: 'message-visible',
          conversation_id: 'conversation-visible',
        }),
      ];

      const { useChatStore } = await loadChatStore();
      await useChatStore.getState().initialize();

      expect(useChatStore.getState().conversations.map((conversation: { id: string }) => conversation.id)).not.toContain(
        'conversation-pending-cleanup',
      );
      expect(useChatStore.getState().getConversationMessages('conversation-pending-cleanup')).toEqual([]);
    });

    it('keeps a linked conversation visible while a direct return to draft is recovering', async () => {
      context.tauriAvailable = true;
      appSettingValues.set(
        'pendingLinkedTaskDeletions:v1',
        JSON.stringify([{
          taskId: 'task-returning-to-draft',
          conversationId: 'conversation-returning-to-draft',
          phase: 'draft_reverting',
          targetBranch: '@direct-draft-revert',
          executionTargets: [],
          createdAt: '2026-08-12T00:00:00.000Z',
          updatedAt: '2026-08-12T00:00:00.000Z',
        }]),
      );
      context.chatSnapshotConversations = [
        createChatSnapshotConversation('conversation-returning-to-draft', {
          message_count: 1,
        }),
      ];
      context.chatSnapshotMessages = [
        createChatMessageRecord({
          id: 'message-returning-to-draft',
          conversation_id: 'conversation-returning-to-draft',
        }),
      ];

      const { useChatStore } = await loadChatStore();
      await useChatStore.getState().initialize();

      expect(useChatStore.getState().conversations.map((conversation: { id: string }) => conversation.id)).toContain(
        'conversation-returning-to-draft',
      );
      expect(deleteConversationMock).not.toHaveBeenCalledWith('conversation-returning-to-draft');
    });

    it('reports a semantically invalid deletion saga instead of silently tombstoning its conversation', async () => {
      context.tauriAvailable = true;
      const invalidSaga = JSON.stringify([{
        ownerType: 'conversation',
        ownerId: 'conversation-invalid-saga',
        conversationId: 'conversation-invalid-saga',
        phase: 'prepared',
        createdAt: '2026-08-12T00:00:00.000Z',
        updatedAt: '2026-08-12T00:00:00.000Z',
      }]);
      appSettingValues.set('pendingLinkedTaskDeletions:v1', invalidSaga);
      context.chatSnapshotConversations = [
        createChatSnapshotConversation('conversation-invalid-saga'),
      ];

      const { useChatStore } = await loadChatStore();
      await useChatStore.getState().initializeCritical();

      expect(useChatStore.getState().hydrationStatus).toBe('error');
      expect(useChatStore.getState().lastError).toContain('journal de suppression liée est corrompu');
      expect(appSettingValues.get('pendingLinkedTaskDeletions:v1')).toBe(invalidSaga);
    });

    it('retries a failed SQLite replay recovery on the next bootstrap', async () => {
      context.tauriAvailable = true;
      context.chatSnapshotConversations = [createChatSnapshotConversation('replay-retry')];
      context.chatSnapshotMessages = [
        createChatMessageRecord({
          id: 'replay-anchor',
          conversation_id: 'replay-retry',
          content: 'Edited request',
        }),
      ];
      appSettingValues.set(
        'conversationReplayRecovery:replay-retry',
        JSON.stringify({
          replay_id: 'replay-retry-id',
          session_id: 'session-retry',
          turn_id: 'turn-retry',
          phase: 'launch_ready',
        }),
      );
      dbRestoreConversationReplayMock.mockImplementationOnce(async () => {
        throw new Error('injected SQLite restore failure');
      });
      dbRestoreConversationReplayMock.mockImplementationOnce(async () => {
        appSettingValues.delete('conversationReplayRecovery:replay-retry');
        context.chatSnapshotMessages = [
          createChatMessageRecord({
            id: 'replay-anchor',
            conversation_id: 'replay-retry',
            content: 'Original request',
          }),
          createChatMessageRecord({
            id: 'replay-tail',
            conversation_id: 'replay-retry',
            role: 'assistant',
            content: 'Restored tail',
          }),
        ];
        return true;
      });

      const { useChatStore } = await loadChatStore();
      await useChatStore.getState().initializeCritical();
      expect(useChatStore.getState().conversations).toEqual([]);
      expect(useChatStore.getState().lastError).toContain('Replay recovery is pending');

      await useChatStore.getState().initializeCritical();
      expect(useChatStore.getState().conversations.map((conversation: { id: string }) => conversation.id))
        .toContain('replay-retry');
      expect(dbRestoreConversationReplayMock).toHaveBeenCalledTimes(2);
    });

  });
};
