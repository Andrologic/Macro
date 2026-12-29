import type {
  ConversationRuntimeState,
  Conversation,
} from "../types";
import {
  isTransientCompactionStatus,
  type ConversationCompactionStatus,
} from "./contextCompactionSession";
import { isConversationRuntimeActive } from "../stores/chat/chatRuntimeState";
import { appShutdownActiveRuns } from "./tauriIpc";

export type RestartSafetyActivityKind = "agent" | "execution";

export interface RestartSafetyActivity {
  id: string;
  kind: RestartSafetyActivityKind;
  phase: string;
  title: string | null;
}

export interface RestartSafetySnapshot {
  activeAgents: RestartSafetyActivity[];
  activeExecutions?: RestartSafetyActivity[];
  activeAgentCount: number;
  activeWorkCount: number;
  hasActiveWork: boolean;
}

const restartSafetyActivityKey = (activity: RestartSafetyActivity): string =>
  `${activity.kind}:${activity.id}`;

export const hasUnapprovedRestartSafetyActivity = (
  approved: RestartSafetySnapshot,
  current: RestartSafetySnapshot,
): boolean => {
  const approvedKeys = new Set([
    ...approved.activeAgents.map(restartSafetyActivityKey),
    ...(approved.activeExecutions ?? []).map(restartSafetyActivityKey),
  ]);
  return [...current.activeAgents, ...(current.activeExecutions ?? [])].some(
    (activity) => !approvedKeys.has(restartSafetyActivityKey(activity)),
  );
};

export interface RestartSafetySelectorInput {
  conversations: ReadonlyArray<Pick<Conversation, "id" | "title">>;
  conversationRuntimeById: Readonly<
    Record<string, ConversationRuntimeState | undefined>
  >;
  conversationCompactionStatusById?: Readonly<
    Record<string, Pick<ConversationCompactionStatus, "phase"> | undefined>
  >;
  /** Complete process-owned run ids read through the native shutdown port. */
  executionIds?: ReadonlyArray<string>;
}

/** Read Chat last so work started during native IPC is included too. */
export const readRestartSafetySnapshot = async (
  getChatState: () => Omit<RestartSafetySelectorInput, "executionIds">,
): Promise<RestartSafetySnapshot> => {
  // A failed native read must never be treated as an idle process.
  const executionIds = await appShutdownActiveRuns();
  const { conversations, conversationRuntimeById, conversationCompactionStatusById } = getChatState();
  return selectRestartSafetySnapshot({
    conversations, conversationRuntimeById, conversationCompactionStatusById, executionIds,
  });
};

/** Native admission checks the approved identities again before retiring work. */
export const approvedExecutionIds = (approved: RestartSafetySnapshot): string[] =>
  (approved.activeExecutions ?? []).map(activity => activity.id);

const hasUsableId = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const normalizeTitle = (title: string | undefined, id: string): string | null => {
  const normalized = title?.trim();
  return normalized ? normalized : id || null;
};

const getConversationTitle = (
  conversations: RestartSafetySelectorInput["conversations"],
  conversationId: string,
): string | null => {
  const conversation = conversations.find(
    (candidate) => candidate.id === conversationId,
  );
  return normalizeTitle(conversation?.title, conversationId);
};

const collectActiveAgentActivities = (
  input: RestartSafetySelectorInput,
): RestartSafetyActivity[] => {
  const activitiesByConversationId = new Map<string, RestartSafetyActivity>();

  for (const [conversationId, runtime] of Object.entries(
    input.conversationRuntimeById,
  )) {
    if (!hasUsableId(conversationId) || !isConversationRuntimeActive(runtime)) {
      continue;
    }

    activitiesByConversationId.set(conversationId, {
      id: conversationId,
      kind: "agent",
      phase: runtime?.phase ?? "unknown",
      title: getConversationTitle(input.conversations, conversationId),
    });
  }

  for (const [conversationId, status] of Object.entries(
    input.conversationCompactionStatusById ?? {},
  )) {
    if (
      !hasUsableId(conversationId) ||
      !status ||
      !isTransientCompactionStatus(status)
    ) {
      continue;
    }

    if (!activitiesByConversationId.has(conversationId)) {
      activitiesByConversationId.set(conversationId, {
        id: conversationId,
        kind: "agent",
        phase: status.phase,
        title: getConversationTitle(input.conversations, conversationId),
      });
    }
  }

  return Array.from(activitiesByConversationId.values());
};

/**
 * Returns the serializable work snapshot used to guard an application restart.
 * Transient Chat work and supplied native executions block shutdown.
 */
export const selectRestartSafetySnapshot = (
  input: RestartSafetySelectorInput,
): RestartSafetySnapshot => {
  const activeAgents = collectActiveAgentActivities(input);
  const activeExecutions = [...new Set(input.executionIds ?? [])].map(id => ({
    id, kind: "execution" as const, phase: "active", title: null,
  }));
  const activeWorkCount = activeAgents.length + activeExecutions.length;

  return {
    activeAgents,
    ...(input.executionIds === undefined ? {} : { activeExecutions }),
    activeAgentCount: activeAgents.length,
    activeWorkCount,
    hasActiveWork: activeWorkCount > 0,
  };
};
