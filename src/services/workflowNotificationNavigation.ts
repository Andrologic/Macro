/** Persisted navigation only. Tool approvals and other mutations are never replayed. */
export type WorkflowNotificationNavigation = {
  kind: 'run';
  runKey: string;
  requestId?: string;
  instanceId?: string;
} | {
  kind: 'conversation';
  requestKind: 'approval' | 'questionnaire';
  conversationId: string;
};

export const sanitizeWorkflowNotificationNavigation = (
  value: unknown,
): WorkflowNotificationNavigation | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Record<string, unknown>;
  const validId = (id: unknown): id is string =>
    typeof id === 'string' && id.length > 0 && id.length <= 2048 && id.trim() === id;
  if (candidate.kind === 'run' && validId(candidate.runKey) &&
      (candidate.requestId === undefined || validId(candidate.requestId)) &&
      (candidate.instanceId === undefined || validId(candidate.instanceId))) {
    return {
      kind: 'run', runKey: candidate.runKey,
      ...(candidate.requestId ? { requestId: candidate.requestId } : {}),
      ...(candidate.instanceId ? { instanceId: candidate.instanceId } : {}),
    };
  }
  if (candidate.kind === 'conversation' &&
      (candidate.requestKind === 'approval' || candidate.requestKind === 'questionnaire') &&
      validId(candidate.conversationId)) {
    return { kind: 'conversation', requestKind: candidate.requestKind, conversationId: candidate.conversationId };
  }
  return undefined;
};
