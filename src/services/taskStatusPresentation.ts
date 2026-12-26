import type { ConversationRuntimeState } from '../types';

export type TaskStatusIndicatorState =
  | 'idle_prompt'
  | 'awaiting_response'
  | 'running'
  | 'in_review'
  | 'completed'
  | 'failed'
  | 'blocked';

type ConversationCompactionActivityStatus = {
  phase?: string | null;
};

const ACTIVE_COMPACTION_PHASES = new Set([
  'compacting',
  'safety_compacting',
  'model_switch_compacting',
  'recovering_overflow',
]);

const isActiveConversationRuntime = (
  runtime: ConversationRuntimeState | undefined
): boolean => runtime?.phase === 'preparing' || runtime?.phase === 'streaming';

const isActiveCompactionStatus = (
  status: ConversationCompactionActivityStatus | undefined
): boolean => Boolean(status?.phase && ACTIVE_COMPACTION_PHASES.has(status.phase));

export const resolveRunningConversationIds = (
  conversationRuntimeById: Record<string, ConversationRuntimeState | undefined>,
  conversationCompactionStatusById: Record<
    string,
    ConversationCompactionActivityStatus | undefined
  > = {}
): Set<string> => {
  const activeConversationIds = new Set(
    Object.entries(conversationRuntimeById)
      .filter(([, runtime]) => isActiveConversationRuntime(runtime))
      .map(([conversationId]) => conversationId)
  );

  for (const [conversationId, status] of Object.entries(
    conversationCompactionStatusById
  )) {
    if (isActiveCompactionStatus(status)) {
      activeConversationIds.add(conversationId);
    }
  }

  return activeConversationIds;
};
