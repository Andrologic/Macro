import type {
  ChatMessage,
  Conversation,
  PersistedContextReference,
  ReasoningEffort,
} from "../types";
import type { DbConversation, DbMessage } from "./tauriIpc";
import type { GenerationAttempt } from "./ai/contracts";
import { parseMessageQuickReplies } from "./chatQuickReplies";
import {
  parseAssistantQuestionnaireState,
  parseUserQuestionnaireResponseState,
} from "./chatQuestionnaires";
import { parseToolTracesJson } from "./toolTraceState";
import { normalizeReasoningEffortValue } from "./reasoningCatalog";

export const normalizeReasoningEffort = (
  value: unknown,
): ReasoningEffort | null => normalizeReasoningEffortValue(value);

export const mapDbConversationToConversation = (
  conversation: DbConversation,
): Conversation => ({
  id: conversation.id,
  title: conversation.title,
  description: conversation.description || "",
  scope_mode: conversation.scope_mode,
  task_id: conversation.task_id,
  group_id: conversation.group_id,
  project_id: conversation.project_id,
  provider_id: conversation.provider_id,
  model_id: conversation.model_id,
  reasoning_effort: normalizeReasoningEffort(conversation.reasoning_effort),
  last_message: conversation.last_message || "",
  message_count: conversation.message_count,
  updated_at: conversation.updated_at,
  is_unread: false,
  is_pinned: conversation.is_pinned,
});

export const parseDbProviderTurnState = (
  raw: string | null,
): ChatMessage["provider_turn_state"] | undefined => {
  if (!raw) return undefined;

  try {
    const parsed = JSON.parse(raw) as ChatMessage["provider_turn_state"] | null;
    if (
      !parsed ||
      parsed.provider !== "chatgpt" ||
      !Array.isArray(parsed.output_items)
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
};

export const parseDbProviderInputItems = (
  raw: string | null,
): ChatMessage["provider_input_items"] | undefined => {
  if (!raw) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export const parseDbGenerationAttempts = (raw: string | null | undefined): GenerationAttempt[] | undefined => {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return undefined;
    const attempts = value.filter((item): item is GenerationAttempt => {
      if (!item || typeof item !== 'object') return false;
      const attempt = item as Partial<GenerationAttempt>;
      return typeof attempt.id === 'string' &&
        (attempt.status === 'completed' || attempt.status === 'partial' || attempt.status === 'abandoned') &&
        typeof attempt.rawText === 'string' && typeof attempt.acceptedText === 'string' &&
        (attempt.costUsd === null || (typeof attempt.costUsd === 'number' && Number.isFinite(attempt.costUsd)));
    });
    return attempts.length ? attempts : undefined;
  } catch {
    return undefined;
  }
};

export const parseDbContextRefs = (
  raw: string | null | undefined,
): PersistedContextReference[] | undefined => {
  if (!raw) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const refs = parsed.filter((item): item is PersistedContextReference => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as Partial<PersistedContextReference>;
      return (
        typeof candidate.id === "string" &&
        typeof candidate.kind === "string" &&
        typeof candidate.title === "string"
      );
    });
    return refs.length > 0 ? refs : undefined;
  } catch {
    return undefined;
  }
};

export const buildAssistantMessagePresentation = (
  content: string,
  hiddenContext?: string,
): Pick<
  ChatMessage,
  "content" | "choices" | "allow_free_response" | "questionnaire"
> => {
  const questionnaireState = parseAssistantQuestionnaireState(
    content,
    hiddenContext,
  );
  const legacyQuickReplies = parseMessageQuickReplies(content);

  return {
    content: questionnaireState.content,
    choices: legacyQuickReplies.choices,
    allow_free_response: legacyQuickReplies.allowFreeResponse,
    questionnaire: questionnaireState.questionnaire,
  };
};

export const assistantTurnRequiresUserReply = (
  content: string,
  hiddenContext?: string,
): boolean =>
  parseAssistantQuestionnaireState(content, hiddenContext).requiresUserReply;

export const buildUserMessagePresentation = (
  content: string,
  hiddenContext?: string,
): Pick<ChatMessage, "content" | "questionnaire_response_summary"> => {
  const questionnaireResponseState = parseUserQuestionnaireResponseState(
    content,
    hiddenContext,
  );

  return {
    content: questionnaireResponseState.content,
    questionnaire_response_summary:
      questionnaireResponseState.questionnaireResponseSummary,
  };
};

export const mapDbMessageToChatMessage = (
  message: DbMessage,
  conversationById: Map<string, Conversation>,
): ChatMessage => {
  if (message.portable_history) {
    return {
      id: message.id,
      task_id: "",
      conversation_id: message.conversation_id,
      role: message.role as "user" | "assistant",
      content: message.content,
      timestamp: message.created_at,
      portable_history: { ...message.portable_history, version: 1 },
    };
  }
  const taskId = conversationById.get(message.conversation_id)?.task_id ?? "";
  if (message.role === "assistant") {
    const presentation = buildAssistantMessagePresentation(
      message.content,
      message.hidden_context ?? undefined,
    );
    return {
      id: message.id,
      turn_id: message.turn_id ?? null,
      ...(message.has_restored_images ? { has_restored_images: true } : {}),
      task_id: taskId,
      conversation_id: message.conversation_id,
      role: message.role as "user" | "assistant",
      content: presentation.content,
      timestamp: message.created_at,
      choices: presentation.choices,
      allow_free_response: presentation.allow_free_response,
      questionnaire: presentation.questionnaire,
      tool_traces: parseToolTracesJson(message.tool_traces_json),
      hidden_context: message.hidden_context ?? undefined,
      provider_input_items: parseDbProviderInputItems(
        message.provider_input_items_json,
      ),
      provider_turn_state: parseDbProviderTurnState(
        message.provider_turn_state_json,
      ),
      context_refs: parseDbContextRefs(message.context_refs_json),
      completion_reason: message.completion_reason ?? undefined,
      generation_attempts: parseDbGenerationAttempts(message.generation_attempts_json),
    };
  }

  const userPresentation = buildUserMessagePresentation(
    message.content,
    message.hidden_context ?? undefined,
  );
  return {
    id: message.id,
    turn_id: message.turn_id ?? null,
    ...(message.has_restored_images ? { has_restored_images: true } : {}),
    task_id: taskId,
    conversation_id: message.conversation_id,
    role: message.role as "user" | "assistant",
    content: userPresentation.content,
    timestamp: message.created_at,
    questionnaire_response_summary:
      userPresentation.questionnaire_response_summary,
    tool_traces: parseToolTracesJson(message.tool_traces_json),
    hidden_context: message.hidden_context ?? undefined,
    provider_input_items: parseDbProviderInputItems(
      message.provider_input_items_json,
    ),
    provider_turn_state: parseDbProviderTurnState(
      message.provider_turn_state_json,
    ),
    context_refs: parseDbContextRefs(message.context_refs_json),
    completion_reason: message.completion_reason ?? undefined,
  };
};
