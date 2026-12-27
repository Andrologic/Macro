import type { DesktopStorePorts } from './desktopStorePorts';
import type { Conversation } from '../../types';
import { PilotConversationSendPreflightRejection, PilotError, stableJson } from './protocol';
import {
  assertPilotReservationCurrent,
  reservePilotAction,
  type PilotActionReservation,
} from './actionReservations';

export interface DesktopActionGuard {
  assertCurrent(): void;
  authorizeBeforeEffect(options?: {
    revision: 'expected' | 'consumed';
  }): Promise<void>;
}

export interface DesktopDecisionRef {
  conversation_id: string;
  assistant_message_id: string;
}

export interface DesktopDecisionAnswer {
  step_id: string;
  answer: string;
}

export interface DesktopToolApprovalRef {
  conversation_id: string;
  assistant_message_id: string;
  tool_call_id: string;
}

export type DesktopToolApprovalPayload =
  | { verdict: 'approve'; grant_scope: 'once' | 'conversation' }
  | { verdict: 'deny'; reason?: string };

export interface DesktopActions {
  selectModel(conversationId: string, selection: { providerId: string; modelId: string; reasoningEffort: import('../../types').ReasoningEffort | null }, guard: DesktopActionGuard): Promise<void>;
  sendConversation(conversationId: string, content: string, guard: DesktopActionGuard): Promise<void>;
  answerDecision(
    ref: DesktopDecisionRef,
    answers: DesktopDecisionAnswer[],
    guard: DesktopActionGuard,
  ): Promise<void>;
  resolveApproval(
    ref: DesktopToolApprovalRef,
    payload: DesktopToolApprovalPayload,
    guard: DesktopActionGuard,
  ): Promise<void>;
  cancel(conversationId: string, guard: DesktopActionGuard): Promise<void>;
}

const invalidReference = (): never => {
  throw new PilotError('invalid_reference');
};

const unavailable = (): never => {
  throw new PilotError('unavailable');
};

const createEffectGate = (
  guard: DesktopActionGuard,
  reservation: PilotActionReservation,
) => {
  let authorized = false;
  return {
    assertPreparing: () => {
      assertPilotReservationCurrent(reservation);
      if (!authorized) guard.assertCurrent();
    },
    beforeEffect: async () => {
      assertPilotReservationCurrent(reservation);
      if (!authorized) {
        guard.assertCurrent();
        await guard.authorizeBeforeEffect({ revision: 'expected' });
        guard.assertCurrent();
        assertPilotReservationCurrent(reservation);
        authorized = true;
        return;
      }
      await guard.authorizeBeforeEffect({ revision: 'consumed' });
      assertPilotReservationCurrent(reservation);
    },
  };
};

const requireConversationProvider = (
  conversation: Conversation,
): void => {
  if (!conversation.provider_id || !conversation.model_id) unavailable();
};

export const createDesktopActions = (ports: DesktopStorePorts): DesktopActions => ({
  selectModel: async (conversationId, selection, guard) => {
    const conversation = ports.chat().conversations.find(item => item.id === conversationId);
    if (!conversation) invalidReference();
    const reservation = reservePilotAction({ conversationId });
    const gate = createEffectGate(guard, reservation);
    try {
      await ports.chat().selectConversationAI(conversationId, selection, { pilotActionToken: reservation.token, beforeEffect: gate.beforeEffect });
      assertPilotReservationCurrent(reservation);
    } finally { reservation.release(); }
  },
  sendConversation: async (conversationId, content, guard) => {
    if (!content.trim()) invalidReference();
    const reservation = reservePilotAction({ conversationId });
    const gate = createEffectGate(guard, reservation);
    let sendInvoked = false;
    try {
      gate.assertPreparing();
      if (!ports.chat().conversations.some(candidate => candidate.id === conversationId)) {
        await ports.chat().refreshConversationMetadata();
        gate.assertPreparing();
      }
      const chat = ports.chat();
      const conversation = chat.conversations.find(candidate => candidate.id === conversationId);
      if (!conversation || (conversation.scope_mode !== 'Chat' && conversation.scope_mode !== 'Architect') || conversation.task_id) return invalidReference();
      requireConversationProvider(conversation);
      const configuration = (value: typeof conversation) => stableJson({
        scope: value.scope_mode, task: value.task_id, project: value.project_id, group: value.group_id,
        provider: value.provider_id, model: value.model_id, reasoning: value.reasoning_effort,
      });
      const expectedConfiguration = configuration(conversation);
      const assertTarget = () => {
        const current = ports.chat();
        const target = current.conversations.find(candidate => candidate.id === conversationId);
        if (!target || configuration(target) !== expectedConfiguration) throw new PilotError('stale_revision');
        if (current.getActiveQuestionnaire(conversationId) || current.getPendingToolApproval(conversationId)) throw new PilotError('conflict');
      };
      assertTarget();
      const phase = chat.getConversationRuntime(conversationId).phase;
      if (phase !== 'idle' && phase !== 'error') throw new PilotError('conflict');
      await gate.beforeEffect();
      assertTarget();
      const phaseAfterAuthorization = ports.chat().getConversationRuntime(conversationId).phase;
      if (phaseAfterAuthorization !== 'idle' && phaseAfterAuthorization !== 'error') throw new PilotError('conflict');
      sendInvoked = true;
      const result = await ports.chat().sendMessage({
        conversationId, content: content.trim(), contextRefs: [],
        pilotTarget: { mode: conversation.scope_mode, actionToken: reservation.token, beforeEffect: async () => {
          assertTarget();
          await gate.beforeEffect();
          assertTarget();
        } },
      });
      if (result.status !== 'sent') unavailable();
    } catch (error) {
      if (!sendInvoked && error instanceof PilotError) throw new PilotConversationSendPreflightRejection(error.code);
      throw error;
    } finally { reservation.release(); }
  },
  answerDecision: async (ref, answers, guard) => {
    const reservation = reservePilotAction({ conversationId: ref.conversation_id });
    const gate = createEffectGate(guard, reservation);
    try {
      gate.assertPreparing();
      const questionnaire = ports.chat().getActiveQuestionnaire(ref.conversation_id);
      if (!questionnaire || questionnaire.assistantMessageId !== ref.assistant_message_id) {
        return invalidReference();
      }
      const supplied = new Map(answers.map((answer) => [answer.step_id, answer.answer]));
      if (supplied.size !== answers.length || supplied.size !== questionnaire.totalSteps) {
        invalidReference();
      }
      for (const step of questionnaire.questionnaire.questions) {
        if (!supplied.get(step.id)?.trim()) invalidReference();
      }

      await gate.beforeEffect();
      const chat = ports.chat();
      for (let index = 0; index < questionnaire.questionnaire.questions.length; index += 1) {
        const step = questionnaire.questionnaire.questions[index]!;
        chat.setActiveQuestionnaireStep(ref.conversation_id, index);
        if (!chat.recordActiveQuestionnaireAnswer(ref.conversation_id, supplied.get(step.id)!)) {
          invalidReference();
        }
      }
      const result = await chat.submitActiveQuestionnaire(ref.conversation_id, {
        pilotActionToken: reservation.token,
        beforeEffect: gate.beforeEffect,
      });
      if (!result || result.status !== 'sent') unavailable();
    } finally {
      reservation.release();
    }
  },

  resolveApproval: async (ref, payload, guard) => {
    const reservation = reservePilotAction({ conversationId: ref.conversation_id });
    const gate = createEffectGate(guard, reservation);
    try {
      gate.assertPreparing();
      const approval = ports.chat().getPendingToolApproval(ref.conversation_id);
      if (
        !approval ||
        approval.assistantMessageId !== ref.assistant_message_id ||
        approval.toolCallId !== ref.tool_call_id ||
        approval.recoveryState === 'interrupted'
      ) {
        return invalidReference();
      }
      if (payload.verdict === 'approve' && payload.grant_scope === 'conversation' &&
        approval.canApproveForConversation === false) {
        invalidReference();
      }

      await gate.beforeEffect();
      const current = ports.chat().getPendingToolApproval(ref.conversation_id);
      if (current !== approval) invalidReference();
      const chat = ports.chat();
      const resolution = payload.verdict === 'deny'
        ? { kind: 'deny' as const, reason: payload.reason }
        : { kind: payload.grant_scope === 'conversation'
          ? 'allow_conversation' as const
          : 'allow_once' as const };
      const settled = await chat.resolvePendingToolApprovalForPilot({
        conversationId: ref.conversation_id,
        assistantMessageId: ref.assistant_message_id,
        toolCallId: ref.tool_call_id,
        resolution,
        pilotActionToken: reservation.token,
        beforeEffect: gate.beforeEffect,
      });
      if (
        settled.kind === 'expired' ||
        (payload.verdict === 'approve' && settled.kind === 'deny')
      ) {
        unavailable();
      }
    } finally {
      reservation.release();
    }
  },

  cancel: async (conversationId, guard) => {
    const reservation = reservePilotAction({ conversationId });
    const gate = createEffectGate(guard, reservation);
    try {
      gate.assertPreparing();
      const chat = ports.chat();
      if (!chat.conversations.some((conversation) => conversation.id === conversationId)) {
        invalidReference();
      }
      const runtime = chat.getConversationRuntime(conversationId);
      if (runtime.phase !== 'preparing' && runtime.phase !== 'streaming') unavailable();
      await gate.beforeEffect();
      ports.chat().stopConversationStream(conversationId, reservation.token);
    } finally {
      reservation.release();
    }
  },
});
