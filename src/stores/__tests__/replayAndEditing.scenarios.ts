import { describe, expect, it, mock, spyOn } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useMessageReplay } from '../../components/chat/useMessageReplay';
import type { CompactionPass, Conversation } from '../../types';
import type { UseChatStoreScenarioContext } from '../useChatStore.test';

export const registerReplayAndEditingScenarios = (
  context: UseChatStoreScenarioContext,
) => {
  const {
    appState,
    chatAdmissionBeginMock,
    createConversation,
    createDeferred,
    createIdleChatStoreState,
    createMessageMock,
    dbCompleteConversationReplayMock,
    dbFinalizeConversationReplayMock,
    dbMarkConversationReplayLaunchedMock,
    dbPrepareConversationReplayMock,
    dbRestoreConversationReplayMock,
    deleteMessagesAfterMock,
    flushAsyncWork,
    loadChatStore,
    streamChatMock,
    updateMessageMock,
  } = context;

  describe('useChatStore replay and editing', () => {
    it('rejects multiple AgSDL selections before direct edit persistence or replay', async () => {
      const { useChatStore } = await loadChatStore();
      const original = { id: 'replay-user', task_id: '', conversation_id: 'chat-conv', role: 'user' as const, content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z' };
      useChatStore.setState(createIdleChatStoreState({
        conversations: [createConversation('chat-conv')], messages: [original],
        selectedConversationId: 'chat-conv',
      }));
      for (const native of [false, true]) {
        context.tauriAvailable = native;
        await expect(useChatStore.getState().editMessage(original.id, 'Edited', {
          replaceStructuredFields: true,
          contextRefs: [
            { id: 'first', kind: 'agsdl', title: 'First' },
            { id: 'foreign', kind: 'agsdl', title: 'Foreign' },
          ],
        })).rejects.toThrow('Keep only one blueprint selection');
      }
      expect(useChatStore.getState().messages).toEqual([original]);
      expect(updateMessageMock).not.toHaveBeenCalled();
      expect(dbPrepareConversationReplayMock).not.toHaveBeenCalled();
      expect(deleteMessagesAfterMock).not.toHaveBeenCalled();
      expect(streamChatMock).not.toHaveBeenCalled();
    });

    it('replaces an edited questionnaire response, trims later messages, and restarts the chat from the updated answer', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';

      const { useChatStore } = await loadChatStore();
      useChatStore.setState({
        conversations: [createConversation('chat-conv', '')],
        messages: [
          {
            id: 'assistant-questionnaire',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'assistant',
            content: 'Need two clarifications.',
            timestamp: '2026-04-14T10:00:00.000Z',
            provider_input_items: [
              {
                type: 'function_call',
                call_id: 'call_question',
                name: 'question',
                arguments:
                  '{"intro":"Need two clarifications.","questions":[{"id":"scope","prompt":"Which scope should I use?","choices":["Minimal","Balanced","Large"]},{"id":"risk","prompt":"How risky can the change be?","choices":["Safe","Moderate","Aggressive"],"free_text_placeholder":"Custom answer"}]}',
              },
            ],
            questionnaire: {
              intro: 'Need two clarifications.',
              source: 'tool',
              questions: [
                {
                  id: 'scope',
                  prompt: 'Which scope should I use?',
                  choices: ['Minimal', 'Balanced', 'Large'],
                },
                {
                  id: 'risk',
                  prompt: 'How risky can the change be?',
                  choices: ['Safe', 'Moderate', 'Aggressive'],
                  free_text_placeholder: 'Custom answer',
                },
              ],
            },
          },
          {
            id: 'user-questionnaire',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'user',
            content:
              'Which scope should I use?: Balanced\nHow risky can the change be?: Stay below one day of rework',
            timestamp: '2026-04-14T10:01:00.000Z',
            questionnaire_response_summary: {
              assistantMessageId: 'assistant-questionnaire',
              source: 'tool',
              originToolCallId: 'call_question',
              items: [
                {
                  id: 'scope',
                  prompt: 'Which scope should I use?',
                  answer: 'Balanced',
                },
                {
                  id: 'risk',
                  prompt: 'How risky can the change be?',
                  answer: 'Stay below one day of rework',
                },
              ],
            },
            provider_input_items: [
              {
                type: 'function_call_output',
                call_id: 'call_question',
                output:
                  'Questionnaire responses:\n- Which scope should I use?: Balanced\n- How risky can the change be?: Stay below one day of rework',
              },
              {
                type: 'message',
                role: 'user',
                content: [
                  {
                    type: 'input_text',
                    text:
                      'Which scope should I use?: Balanced\nHow risky can the change be?: Stay below one day of rework',
                  },
                ],
              },
            ],
          },
          {
            id: 'assistant-after',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'assistant',
            content: 'Thanks, I can continue.',
            timestamp: '2026-04-14T10:02:00.000Z',
          },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        isLoading: false,
        isStreaming: false,
        sendState: 'idle',
        lastError: null,
        abortController: null,
        messageImagesByMessageId: {},
        questionnaireDraftsByConversationId: {},
        composerContextRefs: [],
      });

      expect(
        useChatStore.getState().startQuestionnaireResponseEdit('user-questionnaire'),
      ).toBe(true);
      useChatStore
        .getState()
        .recordActiveQuestionnaireAnswer('chat-conv', 'Large');
      expect(useChatStore.getState().getActiveQuestionnaire('chat-conv')).toMatchObject({
        mode: 'editing_response',
        responseMessageId: 'user-questionnaire',
        currentStepIndex: 0,
        answersByStepId: {
          scope: 'Large',
          risk: 'Stay below one day of rework',
        },
      });

      await useChatStore.getState().submitActiveQuestionnaire('chat-conv');
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));

      const conversationMessages = useChatStore.getState().getConversationMessages('chat-conv');
      const updatedUserMessage = conversationMessages.find(
        (message: { id: string }) => message.id === 'user-questionnaire'
      );
      expect(updatedUserMessage?.questionnaire_response_summary).toEqual({
        assistantMessageId: 'assistant-questionnaire',
        source: 'tool',
        originToolCallId: 'call_question',
        items: [
          {
            id: 'scope',
            prompt: 'Which scope should I use?',
            answer: 'Large',
          },
          {
            id: 'risk',
            prompt: 'How risky can the change be?',
            answer: 'Stay below one day of rework',
          },
        ],
      });
      expect(updatedUserMessage?.content).toBe(
        'Which scope should I use?: Large\nHow risky can the change be?: Stay below one day of rework',
      );
      expect(
        conversationMessages.some((message: { id: string }) => message.id === 'assistant-after')
      ).toBe(false);
      expect(useChatStore.getState().questionnaireDraftsByConversationId['chat-conv']).toBeUndefined();

      expect(updateMessageMock).toHaveBeenCalledWith(
        'user-questionnaire',
        'Which scope should I use?: Large\nHow risky can the change be?: Stay below one day of rework',
        expect.objectContaining({
          hiddenContext: expect.stringContaining('<questionnaire_response_context>'),
          providerInputItems: [
            {
              type: 'function_call_output',
              call_id: 'call_question',
              output:
                'Questionnaire responses:\n- Which scope should I use?: Large\n- How risky can the change be?: Stay below one day of rework',
            },
            {
              type: 'message',
              role: 'user',
              content: [
                {
                  type: 'input_text',
                  text:
                    'Which scope should I use?: Large\nHow risky can the change be?: Stay below one day of rework',
                },
              ],
            },
          ],
        }),
      );
      expect(dbPrepareConversationReplayMock).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: 'chat-conv',
          messageId: 'user-questionnaire',
        }),
      );
      expect(streamChatMock).toHaveBeenCalledTimes(1);
      const streamOptions = ((streamChatMock as unknown as {
        mock: { calls: Array<Array<unknown>> };
      }).mock.calls[0]?.[0] ?? null) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(streamOptions.messages.some((message) =>
        message.role === 'user' &&
        message.content ===
          'Which scope should I use?: Large\nHow risky can the change be?: Stay below one day of rework'
      )).toBe(true);
    });

    it('prunes session compaction markers at and after a replayed message', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';

      const { useChatStore } = await loadChatStore();
      useChatStore.setState({
        conversations: [
          createConversation('chat-conv', ''),
          createConversation('other-conv', ''),
        ],
        messages: [
          {
            id: 'u1',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'user',
            content: 'First user request',
            timestamp: '2026-04-14T10:00:00.000Z',
          },
          {
            id: 'a1',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'assistant',
            content: 'First assistant answer',
            timestamp: '2026-04-14T10:01:00.000Z',
          },
          {
            id: 'u2',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'user',
            content: 'Second user request',
            timestamp: '2026-04-14T10:02:00.000Z',
          },
          {
            id: 'a2',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'assistant',
            content: 'Second assistant answer',
            timestamp: '2026-04-14T10:03:00.000Z',
          },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        isLoading: false,
        isStreaming: false,
        sendState: 'idle',
        lastError: null,
        abortController: null,
        messageImagesByMessageId: {},
        questionnaireDraftsByConversationId: {},
        composerContextRefs: [],
        sessionCompactionEventsByConversationId: {
          'chat-conv': [
            {
              id: 'compaction-before-replay',
              status: 'completed' as const,
              displayAfterMessageId: 'u1',
              logicalUpToMessageId: 'a1',
              kind: 'manual' as const,
              startedAt: '2026-04-14T10:01:10.000Z',
              completedAt: '2026-04-14T10:01:20.000Z',
            },
            {
              id: 'compaction-at-replay',
              status: 'completed' as const,
              displayAfterMessageId: 'u2',
              logicalUpToMessageId: 'u2',
              kind: 'safety_prestream' as const,
              startedAt: '2026-04-14T10:02:10.000Z',
              completedAt: '2026-04-14T10:02:20.000Z',
            },
            {
              id: 'compaction-after-replay',
              status: 'running' as const,
              displayAfterMessageId: 'a2',
              kind: 'manual' as const,
              startedAt: '2026-04-14T10:03:10.000Z',
            },
            {
              id: 'compaction-without-anchor',
              status: 'completed' as const,
              displayAfterMessageId: null,
              kind: 'manual' as const,
              startedAt: '2026-04-14T10:04:10.000Z',
              completedAt: '2026-04-14T10:04:20.000Z',
            },
          ],
          'other-conv': [
            {
              id: 'other-compaction',
              status: 'completed' as const,
              displayAfterMessageId: 'other-message',
              kind: 'manual' as const,
              startedAt: '2026-04-14T10:05:10.000Z',
              completedAt: '2026-04-14T10:05:20.000Z',
            },
          ],
        },
      });

      await useChatStore.getState().editMessage('u2', 'Second user request updated');
      await flushAsyncWork();

      expect(dbPrepareConversationReplayMock).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'chat-conv', messageId: 'u2' }),
      );
      expect(
        useChatStore.getState().sessionCompactionEventsByConversationId[
          'chat-conv'
        ],
      ).toEqual([
        expect.objectContaining({
          id: 'compaction-before-replay',
          displayAfterMessageId: 'u1',
        }),
      ]);
      expect(
        useChatStore.getState().sessionCompactionEventsByConversationId[
          'other-conv'
        ],
      ).toEqual([
        expect.objectContaining({
          id: 'other-compaction',
        }),
      ]);
    });

    it('leaves the stored code checkpoints of a former task untouched when a message is replayed', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';
      const stored = JSON.stringify({ version: 2, checkpoints: [], oldestCompleteSequence: 2 });
      context.appSettingValues.set('agentCodeCheckpoints:chat-conv', stored);
      const { useChatStore } = await loadChatStore();
      useChatStore.setState(createIdleChatStoreState({
        conversations: [createConversation('chat-conv', '')],
        messages: [
          { id: 'replay-user', task_id: '', conversation_id: 'chat-conv', role: 'user', content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z' },
          { id: 'replay-assistant', task_id: '', conversation_id: 'chat-conv', role: 'assistant', content: 'Existing answer', timestamp: '2026-04-14T10:01:00.000Z' },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
      }));

      await useChatStore.getState().editMessage('replay-user', 'Updated request');

      expect(dbPrepareConversationReplayMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ conversationId: 'chat-conv', codeCheckpointsJson: null }),
      );
      expect(context.appSettingValues.get('agentCodeCheckpoints:chat-conv')).toBe(stored);
    });

    for (const code of ['CHAT_ADMISSION_INTERRUPTED_RESPONSE', 'CHAT_ADMISSION_EFFECT_UNRECONCILED']) {
      it(`keeps the editor open and restores message images when admission refuses an edit: ${code}`, async () => {
        context.tauriAvailable = true;
        appState.mode = 'Chat';
        const { useChatStore } = await loadChatStore();
        const conversationId = 'interrupted-chat';
        const user = {
          id: 'original-user', conversation_id: conversationId, task_id: '', turn_id: 'original-turn',
          role: 'user' as const, content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z',
        };
        const messages = [user, {
          ...user, id: 'empty-response', role: 'assistant' as const, content: '', timestamp: '2026-04-14T10:01:00.000Z',
        }];
        const original = {
          id: 'original-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', createdAt: user.timestamp,
        };
        useChatStore.setState(createIdleChatStoreState({
          conversations: [{ ...createConversation(conversationId), project_id: null, group_id: null }],
          messages: structuredClone(messages),
          selectedConversationId: conversationId,
          selectedConversationIdsByMode: { Chat: conversationId },
          messageImagesByMessageId: { [user.id]: [original] },
        }));
        chatAdmissionBeginMock.mockRejectedValueOnce({ code, message: 'Admission refused' });
        const state = useChatStore.getState();
        const onEditCommitted = mock(() => {});
        let replay!: ReturnType<typeof useMessageReplay>;
        function ReplayProbe() {
          replay = useMessageReplay({ ...state, onEditCommitted });
          return null;
        }
        renderToStaticMarkup(createElement(ReplayProbe));

        await expect(replay({
          kind: 'edit', messageId: user.id, content: 'Edited request', replaceStructuredFields: true,
          images: [{ ...original, id: 'replacement-image', dataUrl: 'data:image/png;base64,AQ==' }],
        })).rejects.toBeDefined();
        expect(chatAdmissionBeginMock).toHaveBeenCalledTimes(1);
        expect(onEditCommitted).not.toHaveBeenCalled();
        expect(state.getMessageImages(user.id)).toEqual([original]);
        expect(useChatStore.getState().messages).toEqual(messages);
        expect(dbPrepareConversationReplayMock).not.toHaveBeenCalled();
        expect(streamChatMock).not.toHaveBeenCalled();
      });
    }

    for (const scenario of ['confirmed', 'switched conversation', 'switched model', 'saved copy', 'unreconciled effect'] as const) {
      it(`guards regeneration after interrupted admission: ${scenario}`, async () => {
        context.tauriAvailable = true;
        appState.mode = 'Chat';
        const { notify } = await import('../../components/ui/toastService');
        const { useChatStore } = await loadChatStore();
        const conversationId = 'interrupted-chat';
        const user = {
          id: 'original-user', conversation_id: conversationId, task_id: '', turn_id: 'original-turn',
          role: 'user', content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z',
        };
        const messages = [user, {
          ...user, id: 'empty-response', role: 'assistant', content: '', timestamp: '2026-04-14T10:01:00.000Z',
        }];
        useChatStore.setState(createIdleChatStoreState({
          conversations: [conversationId, 'other-chat'].map(id => ({
            ...createConversation(id), project_id: null, group_id: null,
          })),
          messages: structuredClone(messages),
          selectedConversationId: conversationId,
          selectedConversationIdsByMode: { Chat: conversationId },
        }));
        chatAdmissionBeginMock.mockRejectedValueOnce({
          code: scenario === 'unreconciled effect'
            ? 'CHAT_ADMISSION_EFFECT_UNRECONCILED'
            : 'CHAT_ADMISSION_INTERRUPTED_RESPONSE',
          message: 'Admission refused',
        });
        const notice = spyOn(notify, 'actionRequired').mockReturnValue('interrupted-response');
        const warning = spyOn(notify, 'warning').mockReturnValue('blocked-response');
        try {
          await useChatStore.getState().editMessage(user.id, user.content, { regenerate: true });
          await flushAsyncWork();
          expect(chatAdmissionBeginMock).toHaveBeenCalledTimes(1);
          expect(chatAdmissionBeginMock.mock.calls[0].slice(1, 3)).toEqual([conversationId, user.turn_id]);
          expect(useChatStore.getState().messages).toEqual(messages);
          expect(useChatStore.getState().getConversationRuntime(conversationId).phase).not.toBe('preparing');
          expect(dbPrepareConversationReplayMock).not.toHaveBeenCalled();
          expect(streamChatMock).not.toHaveBeenCalled();
          if (scenario === 'unreconciled effect') {
            expect(warning).toHaveBeenCalledTimes(1);
            expect(notice).not.toHaveBeenCalled();
            return;
          }

          expect(notice).toHaveBeenCalledTimes(1);
          const { actions } = notice.mock.calls[0][1];
          expect(actions).toHaveLength(1);
          if (scenario === 'switched conversation') {
            useChatStore.setState({
              selectedConversationId: 'other-chat',
              selectedConversationIdsByMode: { Chat: 'other-chat' },
            });
          } else if (scenario === 'switched model') {
            context.providerState.selectedModelId = 'other-model';
          } else if (scenario === 'saved copy') {
            window.localStorage.setItem('macro_chat_unsaved_assistant_responses_v1', JSON.stringify({
              'empty-response': { ...messages[1], content: 'Recovered text', persistence_state: 'failed' },
            }));
          }
          await actions[0].onClick();
          await flushAsyncWork();
          if (scenario !== 'confirmed') {
            expect(chatAdmissionBeginMock).toHaveBeenCalledTimes(1);
            expect(dbPrepareConversationReplayMock).not.toHaveBeenCalled();
            expect(streamChatMock).not.toHaveBeenCalled();
            expect(useChatStore.getState().messages).toEqual(messages);
            return;
          }

          expect(chatAdmissionBeginMock).toHaveBeenCalledTimes(2);
          const [, retryConversationId, turnId] = chatAdmissionBeginMock.mock.calls[1];
          expect(retryConversationId).toBe(conversationId);
          expect(turnId).not.toBe(user.turn_id);
          expect(dbPrepareConversationReplayMock).toHaveBeenCalledTimes(1);
          expect(dbPrepareConversationReplayMock).toHaveBeenCalledWith(expect.objectContaining({
            conversationId, messageId: user.id, turnId, interruptedTurnId: user.turn_id,
          }));
          expect(streamChatMock).toHaveBeenCalledTimes(1);
        } finally {
          warning.mockRestore();
          notice.mockRestore();
        }
      });
    }

    it('keeps the transcript tail in state when the atomic replay trim fails', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';
      dbPrepareConversationReplayMock.mockImplementation(async () => {
        throw new Error('injected replay trim failure');
      });

      const { useChatStore } = await loadChatStore();
      useChatStore.setState({
        conversations: [createConversation('chat-conv', '')],
        messages: [
          {
            id: 'replay-user',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'user',
            content: 'Original request',
            timestamp: '2026-04-14T10:00:00.000Z',
          },
          {
            id: 'replay-assistant',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'assistant',
            content: 'Existing answer',
            timestamp: '2026-04-14T10:01:00.000Z',
          },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        isLoading: false,
        isStreaming: false,
        sendState: 'idle',
        lastError: null,
        abortController: null,
        messageImagesByMessageId: {},
        questionnaireDraftsByConversationId: {},
        composerContextRefs: [],
      });

      await expect(useChatStore.getState().editMessage('replay-user', 'Updated request'))
        .rejects.toThrow('injected replay trim failure');

      expect(dbPrepareConversationReplayMock).toHaveBeenCalledTimes(1);
      expect(
        useChatStore.getState().getConversationMessages('chat-conv').map((message: { id: string }) => message.id),
      ).toEqual(['replay-user', 'replay-assistant']);
      expect(streamChatMock).not.toHaveBeenCalled();
      expect(useChatStore.getState().lastError).toContain('injected replay trim failure');
    });

    it('restores the replay snapshot after a post-trim launch failure', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';
      createMessageMock.mockImplementationOnce(async () => {
        throw new Error('injected placeholder persistence failure');
      });
      context.citationRecords = [
        {
          id: 'citation-tail',
          type: 'file',
          scope: 'context',
          source: 'tail.md',
          title: 'Tail',
          messageId: 'replay-assistant',
          conversationId: 'chat-conv',
          timestamp: '2026-04-14T10:01:00.000Z',
        },
      ];
      const { useChatStore } = await loadChatStore();
      const originalConversation = {
        ...createConversation('chat-conv', ''),
        last_message: 'Existing answer',
        message_count: 2,
        updated_at: '2026-04-14T10:01:00.000Z',
      };
      useChatStore.setState(createIdleChatStoreState({
        conversations: [originalConversation],
        messages: [
          { id: 'replay-user', task_id: '', conversation_id: 'chat-conv', role: 'user', content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z' },
          { id: 'replay-assistant', task_id: '', conversation_id: 'chat-conv', role: 'assistant', content: 'Existing answer', timestamp: '2026-04-14T10:01:00.000Z' },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        sessionCompactionEventsByConversationId: { 'chat-conv': [] },
      }));

      await expect(useChatStore.getState().editMessage('replay-user', 'Updated request'))
        .rejects.toThrow('injected placeholder persistence failure');

      expect(dbRestoreConversationReplayMock).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'chat-conv' }),
      );
      expect(useChatStore.getState().getConversationMessages('chat-conv')).toEqual([
        expect.objectContaining({ id: 'replay-user', content: 'Original request' }),
        expect.objectContaining({ id: 'replay-assistant', content: 'Existing answer' }),
      ]);
      expect(context.citationRecords).toContainEqual(expect.objectContaining({ id: 'citation-tail' }));
      expect(useChatStore.getState().conversations).toContainEqual(originalConversation);
    });

    it('immediately restores a launched replay when the provider fails before its first token', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';
      const previousImages = [{
        id: 'original-image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==',
        createdAt: '2026-04-14T10:00:00.000Z',
      }];
      streamChatMock.mockImplementationOnce((async (...args: unknown[]) => {
        const options = (args[0] ?? {}) as { onError?: (error: Error) => void };
        options.onError?.(new Error('injected provider failure before first token'));
        return { usage: null };
      }) as unknown as typeof streamChatMock);
      context.citationRecords = [
        {
          id: 'citation-tail',
          type: 'file',
          scope: 'context',
          source: 'tail.md',
          title: 'Tail',
          messageId: 'replay-assistant',
          conversationId: 'chat-conv',
          timestamp: '2026-04-14T10:01:00.000Z',
        },
      ];
      const { useChatStore } = await loadChatStore();
      const originalConversation = {
        ...createConversation('chat-conv', ''),
        last_message: 'Existing answer',
        message_count: 2,
        updated_at: '2026-04-14T10:01:00.000Z',
      };
      const originalCompactionEvents: CompactionPass[] = [];
      useChatStore.setState(createIdleChatStoreState({
        conversations: [originalConversation],
        messages: [
          { id: 'replay-user', task_id: '', conversation_id: 'chat-conv', role: 'user', content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z' },
          { id: 'replay-assistant', task_id: '', conversation_id: 'chat-conv', role: 'assistant', content: 'Existing answer', timestamp: '2026-04-14T10:01:00.000Z' },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        sessionCompactionEventsByConversationId: { 'chat-conv': originalCompactionEvents },
      }));

      await useChatStore.getState().editMessage('replay-user', 'Updated request', { previousImages });
      await flushAsyncWork();

      expect(useChatStore.getState().getMessageImages('replay-user')).toEqual(previousImages);
      expect(dbMarkConversationReplayLaunchedMock).toHaveBeenCalledTimes(1);
      expect(dbRestoreConversationReplayMock).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'chat-conv' }),
      );
      expect(dbFinalizeConversationReplayMock).not.toHaveBeenCalled();
      expect(useChatStore.getState().getConversationMessages('chat-conv')).toEqual([
        expect.objectContaining({ id: 'replay-user', content: 'Original request' }),
        expect.objectContaining({ id: 'replay-assistant', content: 'Existing answer' }),
      ]);
      expect(useChatStore.getState().conversations).toContainEqual(originalConversation);
      expect(useChatStore.getState().sessionCompactionEventsByConversationId['chat-conv']).toBe(
        originalCompactionEvents,
      );
      expect(context.citationRecords).toContainEqual(expect.objectContaining({ id: 'citation-tail' }));
    });

    it('restores only the replay conversation when another conversation changes before provider failure', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';
      const providerFailure = createDeferred<void>();
      streamChatMock.mockImplementationOnce((async (...args: unknown[]) => {
        const options = (args[0] ?? {}) as { onError?: (error: Error) => void };
        await providerFailure.promise;
        options.onError?.(new Error('injected provider failure after another conversation changed'));
        return { usage: null };
      }) as unknown as typeof streamChatMock);
      const { useChatStore } = await loadChatStore();
      useChatStore.setState(createIdleChatStoreState({
        conversations: [
          { ...createConversation('chat-replay', ''), message_count: 2, last_message: 'Existing answer' },
          { ...createConversation('chat-other', ''), message_count: 1, last_message: 'Before replay recovery' },
        ],
        messages: [
          { id: 'replay-user', task_id: '', conversation_id: 'chat-replay', role: 'user', content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z' },
          { id: 'replay-assistant', task_id: '', conversation_id: 'chat-replay', role: 'assistant', content: 'Existing answer', timestamp: '2026-04-14T10:01:00.000Z' },
          { id: 'other-user', task_id: '', conversation_id: 'chat-other', role: 'user', content: 'Before replay recovery', timestamp: '2026-04-14T10:02:00.000Z' },
        ],
        selectedConversationId: 'chat-replay',
        selectedConversationIdsByMode: { Chat: 'chat-replay' },
        sessionCompactionEventsByConversationId: { 'chat-replay': [], 'chat-other': [] },
      }));

      await useChatStore.getState().editMessage('replay-user', 'Updated request');
      await flushAsyncWork();
      useChatStore.getState().addMessage({
        id: 'other-assistant',
        task_id: '',
        conversation_id: 'chat-other',
        role: 'assistant',
        content: 'Concurrent message must survive.',
        timestamp: '2026-04-14T10:03:00.000Z',
      });
      providerFailure.resolve();
      await flushAsyncWork();

      expect(useChatStore.getState().getConversationMessages('chat-replay')).toEqual([
        expect.objectContaining({ id: 'replay-user', content: 'Original request' }),
        expect.objectContaining({ id: 'replay-assistant', content: 'Existing answer' }),
      ]);
      expect(useChatStore.getState().getConversationMessages('chat-other')).toEqual([
        expect.objectContaining({ id: 'other-user' }),
        expect.objectContaining({ id: 'other-assistant', content: 'Concurrent message must survive.' }),
      ]);
      expect(
        useChatStore.getState().conversations.find((conversation: Conversation) => conversation.id === 'chat-other'),
      ).toMatchObject({ message_count: 2, last_message: 'Concurrent message must survive.' });
    });

    it('immediately restores a launched replay when it is aborted before its first token', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';
      streamChatMock.mockImplementationOnce((async (...args: unknown[]) => {
        const options = (args[0] ?? {}) as { signal?: AbortSignal };
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) {
            resolve();
            return;
          }
          options.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { usage: null };
      }) as unknown as typeof streamChatMock);
      context.citationRecords = [
        {
          id: 'citation-tail',
          type: 'file',
          scope: 'context',
          source: 'tail.md',
          title: 'Tail',
          messageId: 'replay-assistant',
          conversationId: 'chat-conv',
          timestamp: '2026-04-14T10:01:00.000Z',
        },
      ];
      const { useChatStore } = await loadChatStore();
      const originalConversation = {
        ...createConversation('chat-conv', ''),
        last_message: 'Existing answer',
        message_count: 2,
        updated_at: '2026-04-14T10:01:00.000Z',
      };
      useChatStore.setState(createIdleChatStoreState({
        conversations: [originalConversation],
        messages: [
          { id: 'replay-user', task_id: '', conversation_id: 'chat-conv', role: 'user', content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z' },
          { id: 'replay-assistant', task_id: '', conversation_id: 'chat-conv', role: 'assistant', content: 'Existing answer', timestamp: '2026-04-14T10:01:00.000Z' },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        sessionCompactionEventsByConversationId: { 'chat-conv': [] },
      }));

      await useChatStore.getState().editMessage('replay-user', 'Updated request');
      await flushAsyncWork();
      useChatStore.getState().stopConversationStream('chat-conv');
      await flushAsyncWork();

      expect(dbMarkConversationReplayLaunchedMock).toHaveBeenCalledTimes(1);
      expect(dbRestoreConversationReplayMock).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'chat-conv' }),
      );
      expect(useChatStore.getState().getConversationMessages('chat-conv')).toEqual([
        expect.objectContaining({ id: 'replay-user', content: 'Original request' }),
        expect.objectContaining({ id: 'replay-assistant', content: 'Existing answer' }),
      ]);
      expect(useChatStore.getState().conversations).toContainEqual(originalConversation);
      expect(context.citationRecords).toContainEqual(expect.objectContaining({ id: 'citation-tail' }));
    });

    it('does not start the provider when durable replay completion fails', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';
      dbCompleteConversationReplayMock.mockImplementationOnce(async () => {
        throw new Error('injected replay completion failure');
      });
      context.citationRecords = [
        {
          id: 'citation-tail',
          type: 'file',
          scope: 'context',
          source: 'tail.md',
          title: 'Tail',
          messageId: 'replay-assistant',
          conversationId: 'chat-conv',
          timestamp: '2026-04-14T10:01:00.000Z',
        },
      ];
      const { useChatStore } = await loadChatStore();
      useChatStore.setState(createIdleChatStoreState({
        conversations: [createConversation('chat-conv', '')],
        messages: [
          { id: 'replay-user', task_id: '', conversation_id: 'chat-conv', role: 'user', content: 'Original request', timestamp: '2026-04-14T10:00:00.000Z' },
          { id: 'replay-assistant', task_id: '', conversation_id: 'chat-conv', role: 'assistant', content: 'Existing answer', timestamp: '2026-04-14T10:01:00.000Z' },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        sessionCompactionEventsByConversationId: { 'chat-conv': [] },
      }));

      await expect(useChatStore.getState().editMessage('replay-user', 'Updated request'))
        .rejects.toThrow('injected replay completion failure');

      expect(createMessageMock).not.toHaveBeenCalled();
      expect(streamChatMock).not.toHaveBeenCalled();
      expect(dbMarkConversationReplayLaunchedMock).not.toHaveBeenCalled();
      expect(dbRestoreConversationReplayMock).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'chat-conv' }),
      );
      expect(useChatStore.getState().getConversationMessages('chat-conv')).toEqual([
        expect.objectContaining({ id: 'replay-user', content: 'Original request' }),
        expect.objectContaining({ id: 'replay-assistant', content: 'Existing answer' }),
      ]);
      expect(context.citationRecords).toContainEqual(expect.objectContaining({ id: 'citation-tail' }));
    });

    it('submits legacy quick-reply questionnaires without fabricating a function call output', async () => {
      appState.mode = 'Chat';

      const { useChatStore } = await loadChatStore();
      useChatStore.setState({
        conversations: [createConversation('chat-conv', '')],
        messages: [
          {
            id: 'assistant-questionnaire',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'assistant',
            content: 'Need one decision.',
            timestamp: '2026-04-14T10:00:00.000Z',
            questionnaire: {
              intro: 'Need one decision.',
              source: 'legacy_quick_replies',
              questions: [
                {
                  id: 'scope',
                  prompt: 'Which scope should I use?',
                  choices: ['Minimal', 'Balanced', 'Large'],
                },
              ],
            },
          },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        isLoading: false,
        isStreaming: false,
        sendState: 'idle',
        lastError: null,
        abortController: null,
        messageImagesByMessageId: {},
        questionnaireDraftsByConversationId: {},
        composerContextRefs: [],
      });

      useChatStore
        .getState()
        .recordActiveQuestionnaireAnswer('chat-conv', 'Balanced');

      await useChatStore.getState().submitActiveQuestionnaire('chat-conv');

      const userMessage = useChatStore
        .getState()
        .getConversationMessages('chat-conv')
        .filter((message: { role: string }) => message.role === 'user')
        .at(-1);

      expect(userMessage?.questionnaire_response_summary).toEqual({
        assistantMessageId: 'assistant-questionnaire',
        source: 'legacy_quick_replies',
        items: [
          {
            id: 'scope',
            prompt: 'Which scope should I use?',
            answer: 'Balanced',
          },
        ],
      });
      expect(userMessage?.provider_input_items).toEqual([
        {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: 'Which scope should I use?: Balanced',
            },
          ],
        },
      ]);
    });

    it('keeps edited legacy questionnaire responses free of function_call_output items', async () => {
      context.tauriAvailable = true;
      appState.mode = 'Chat';

      const { useChatStore } = await loadChatStore();
      useChatStore.setState({
        conversations: [createConversation('chat-conv', '')],
        messages: [
          {
            id: 'assistant-questionnaire',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'assistant',
            content: 'Need one decision.',
            timestamp: '2026-04-14T10:00:00.000Z',
            questionnaire: {
              intro: 'Need one decision.',
              source: 'legacy_quick_replies',
              questions: [
                {
                  id: 'scope',
                  prompt: 'Which scope should I use?',
                  choices: ['Minimal', 'Balanced', 'Large'],
                },
              ],
            },
          },
          {
            id: 'user-questionnaire',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'user',
            content: 'Which scope should I use?: Balanced',
            timestamp: '2026-04-14T10:01:00.000Z',
            questionnaire_response_summary: {
              assistantMessageId: 'assistant-questionnaire',
              source: 'legacy_quick_replies',
              items: [
                {
                  id: 'scope',
                  prompt: 'Which scope should I use?',
                  answer: 'Balanced',
                },
              ],
            },
            provider_input_items: [
              {
                type: 'message',
                role: 'user',
                content: [
                  {
                    type: 'input_text',
                    text: 'Which scope should I use?: Balanced',
                  },
                ],
              },
            ],
          },
          {
            id: 'assistant-after',
            task_id: '',
            conversation_id: 'chat-conv',
            role: 'assistant',
            content: 'Thanks, I can continue.',
            timestamp: '2026-04-14T10:02:00.000Z',
          },
        ],
        selectedConversationId: 'chat-conv',
        selectedConversationIdsByMode: { Chat: 'chat-conv' },
        isLoading: false,
        isStreaming: false,
        sendState: 'idle',
        lastError: null,
        abortController: null,
        messageImagesByMessageId: {},
        questionnaireDraftsByConversationId: {},
        composerContextRefs: [],
      });

      expect(
        useChatStore.getState().startQuestionnaireResponseEdit('user-questionnaire'),
      ).toBe(true);
      useChatStore
        .getState()
        .recordActiveQuestionnaireAnswer('chat-conv', 'Large');
      expect(useChatStore.getState().getActiveQuestionnaire('chat-conv')).toMatchObject({
        mode: 'editing_response',
        responseMessageId: 'user-questionnaire',
        currentStepIndex: 0,
        answersByStepId: {
          scope: 'Large',
        },
      });

      await useChatStore.getState().submitActiveQuestionnaire('chat-conv');
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));

      const updatedUserMessage = useChatStore
        .getState()
        .getConversationMessages('chat-conv')
        .find((message: { id: string }) => message.id === 'user-questionnaire');

      expect(updatedUserMessage?.provider_input_items).toEqual([
        {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: 'Which scope should I use?: Large',
            },
          ],
        },
      ]);
      expect(updateMessageMock).toHaveBeenCalledWith(
        'user-questionnaire',
        'Which scope should I use?: Large',
        expect.objectContaining({
          providerInputItems: [
            {
              type: 'message',
              role: 'user',
              content: [
                {
                  type: 'input_text',
                  text: 'Which scope should I use?: Large',
                },
              ],
            },
          ],
        }),
      );
    });

  });
};
