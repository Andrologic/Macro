import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { PilotError } from './protocol';

const conversation = {
  id: 'conversation-1',
  scope_mode: 'Chat',
  task_id: null as string | null,
  provider_id: 'provider-1',
  model_id: 'model-1',
  reasoning_effort: null,
};

let providerStarts = 0;
const sendMessage = mock(async (payload: {
  pilotTarget?: {
    actionToken?: symbol;
    beforeEffect?: () => Promise<void>;
  };
}) => {
  await payload.pilotTarget?.beforeEffect?.();
  providerStarts += 1;
  return {
    status: 'sent' as const,
    conversationId: conversation.id,
    turnId: 'turn-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
  };
});
const approveOnce = mock(() => undefined);
const approveConversation = mock(() => undefined);
const denyApproval = mock(() => undefined);
const resolveApproval = mock(async (params: {
  resolution: { kind: string };
  beforeEffect?: () => Promise<void>;
}) => {
  await params.beforeEffect?.();
  return params.resolution;
});
const stopConversationStream = mock(() => undefined);
const setQuestionnaireStep = mock(() => undefined);
const recordQuestionnaireAnswer = mock((_conversationId: string, _answer: string) => ({
  completed: false,
  state: null,
}));
const submitQuestionnaire = mock(async () => ({
  status: 'sent' as const,
  conversationId: conversation.id,
  turnId: 'turn-2',
  userMessageId: 'user-2',
  assistantMessageId: 'assistant-2',
}));

const chatState = {
  conversations: [conversation],
  sendMessage,
  getActiveQuestionnaire: mock(() => null as unknown),
  setActiveQuestionnaireStep: setQuestionnaireStep,
  recordActiveQuestionnaireAnswer: recordQuestionnaireAnswer,
  submitActiveQuestionnaire: submitQuestionnaire,
  getPendingToolApproval: mock(() => null as unknown),
  approvePendingToolApprovalOnce: approveOnce,
  approvePendingToolApprovalForConversation: approveConversation,
  denyPendingToolApproval: denyApproval,
  resolvePendingToolApprovalForPilot: resolveApproval,
  getConversationRuntime: mock(() => ({ phase: 'streaming' })),
  stopConversationStream,
};

mock.module('../../stores/useChatStore', () => ({
  useChatStore: { getState: () => chatState },
}));
mock.module('../../stores/useAppStore', () => ({
  useAppStore: {
    getState: () => ({
      getProjectById: (projectId: string) => projectId === 'project-1'
        ? { id: projectId, name: 'Macro' }
        : undefined,
    }),
  },
}));

const { createDesktopActions } = await import('./desktopActions');
const desktopActions = createDesktopActions({
  app: () => ({ getProjectById: (projectId: string) => projectId === 'project-1' ? { id: projectId, name: 'Macro' } : undefined }) as never,
  chat: () => chatState as never,
});

const createGuard = () => ({
  assertCurrent: mock(() => undefined),
  authorizeBeforeEffect: mock(async (_options?: {
    revision: 'expected' | 'consumed';
  }) => undefined),
});

describe('Macro Pilot desktop actions', () => {
  beforeEach(() => {
    conversation.scope_mode = 'Chat';
    conversation.task_id = null;
    providerStarts = 0;
    sendMessage.mockClear();
    approveOnce.mockClear();
    approveConversation.mockClear();
    denyApproval.mockClear();
    resolveApproval.mockClear();
    stopConversationStream.mockClear();
    setQuestionnaireStep.mockClear();
    recordQuestionnaireAnswer.mockClear();
    submitQuestionnaire.mockClear();
    chatState.getActiveQuestionnaire.mockImplementation(() => null);
    chatState.getPendingToolApproval.mockImplementation(() => null);
    chatState.getConversationRuntime.mockImplementation(() => ({ phase: 'streaming' }));
  });

  it('records every questionnaire answer before using the normal submit path', async () => {
    chatState.getActiveQuestionnaire.mockImplementation(() => ({
      conversationId: conversation.id,
      taskId: null,
      assistantMessageId: 'assistant-question',
      totalSteps: 2,
      questionnaire: {
        questions: [
          { id: 'scope', prompt: 'Scope?', choices: ['A', 'B', 'C'] },
          { id: 'risk', prompt: 'Risk?', choices: ['Low', 'Mid', 'High'] },
        ],
      },
    }));

    await desktopActions.answerDecision(
      {
        conversation_id: conversation.id,
        assistant_message_id: 'assistant-question',
      },
      [
        { step_id: 'scope', answer: 'B' },
        { step_id: 'risk', answer: 'Low' },
      ],
      createGuard(),
    );

    expect(recordQuestionnaireAnswer.mock.calls.map((call) => call[1])).toEqual(['B', 'Low']);
    expect(submitQuestionnaire).toHaveBeenCalledWith(
      conversation.id,
      expect.objectContaining({ pilotActionToken: expect.any(Symbol) }),
    );
  });

  it('resolves only the exact live tool request and never resumes an interrupted one', async () => {
    const approval = {
      conversationId: conversation.id,
      assistantMessageId: 'assistant-tool',
      toolCallId: 'call-1',
      canApproveForConversation: true,
    };
    chatState.getPendingToolApproval.mockImplementation(() => approval);
    await desktopActions.resolveApproval(
      {
        conversation_id: conversation.id,
        assistant_message_id: 'assistant-tool',
        tool_call_id: 'call-1',
      },
      { verdict: 'approve', grant_scope: 'conversation' },
      createGuard(),
    );
    expect(resolveApproval).toHaveBeenCalledWith(expect.objectContaining({
      assistantMessageId: 'assistant-tool',
      toolCallId: 'call-1',
      resolution: { kind: 'allow_conversation' },
    }));

    resolveApproval.mockImplementationOnce(async () => ({
      kind: 'deny',
      reason: 'The tool policy changed.',
    }));
    await expect(desktopActions.resolveApproval(
      {
        conversation_id: conversation.id,
        assistant_message_id: 'assistant-tool',
        tool_call_id: 'call-1',
      },
      { verdict: 'approve', grant_scope: 'once' },
      createGuard(),
    )).rejects.toMatchObject({ code: 'unavailable' });

    chatState.getPendingToolApproval.mockImplementation(() => ({
      ...approval,
      recoveryState: 'interrupted',
    }));
    await expect(desktopActions.resolveApproval(
      {
        conversation_id: conversation.id,
        assistant_message_id: 'assistant-tool',
        tool_call_id: 'call-1',
      },
      { verdict: 'deny' },
      createGuard(),
    )).rejects.toMatchObject({ code: 'invalid_reference' });
    expect(denyApproval).not.toHaveBeenCalled();
  });

  it('cancels the targeted conversation without consulting UI selection', async () => {
    await desktopActions.cancel(conversation.id, createGuard());
    expect(stopConversationStream).toHaveBeenCalledWith(
      conversation.id,
      expect.anything(),
    );
  });
});

describe('explicit Chat conversation sending', () => {
  beforeEach(() => {
    conversation.scope_mode = 'Chat'; conversation.task_id = null;
    conversation.model_id = 'model-1';
    chatState.getConversationRuntime.mockImplementation(() => ({ phase: 'idle' }));
    chatState.getActiveQuestionnaire.mockImplementation(() => null);
    chatState.getPendingToolApproval.mockImplementation(() => null);
    sendMessage.mockClear(); providerStarts = 0;
  });
  it('rejects pending decisions and target configuration changes during authorization', async () => {
    const guard = { assertCurrent: () => undefined, authorizeBeforeEffect: async () => undefined };
    chatState.getActiveQuestionnaire.mockImplementation(() => ({ assistantMessageId: 'pending' }));
    await expect(desktopActions.sendConversation(conversation.id, 'Next', guard)).rejects.toThrow('conflict');
    chatState.getActiveQuestionnaire.mockImplementation(() => null);
    guard.authorizeBeforeEffect = async () => { conversation.model_id = 'changed-model'; };
    await expect(desktopActions.sendConversation(conversation.id, 'Next', guard)).rejects.toThrow('stale_revision');
    expect(sendMessage).not.toHaveBeenCalled();
  });
  it('reauthorizes after preparation and refuses revoked sessions before provider effects', async () => {
    let checks = 0;
    const guard = { assertCurrent: () => undefined, authorizeBeforeEffect: async () => {
      if (++checks === 2) throw new PilotError('forbidden');
    } };
    await expect(desktopActions.sendConversation(conversation.id, 'Next', guard)).rejects.toThrow('forbidden');
    expect(checks).toBe(2); expect(providerStarts).toBe(0);
  });
  it('sends to the reserved Chat with an explicit mode and no active composer context', async () => {
    conversation.scope_mode = 'Chat'; conversation.task_id = null;
    chatState.getConversationRuntime.mockImplementation(() => ({ phase: 'idle' }));
    chatState.getActiveQuestionnaire.mockImplementation(() => null);
    chatState.getPendingToolApproval.mockImplementation(() => null);
    sendMessage.mockClear();
    const guard = { assertCurrent: () => undefined, authorizeBeforeEffect: async () => undefined };
    await desktopActions.sendConversation(conversation.id, ' Next message ', guard);
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({ conversationId: conversation.id, content: 'Next message', contextRefs: [], pilotTarget: { mode: 'Chat' } });
  });
  it('rejects a busy conversation before invoking send', async () => {
    conversation.scope_mode = 'Chat'; conversation.task_id = null;
    chatState.getConversationRuntime.mockImplementation(() => ({ phase: 'streaming' }));
    sendMessage.mockClear();
    const guard = { assertCurrent: () => undefined, authorizeBeforeEffect: async () => undefined };
    await expect(desktopActions.sendConversation(conversation.id, 'Next', guard)).rejects.toThrow();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
