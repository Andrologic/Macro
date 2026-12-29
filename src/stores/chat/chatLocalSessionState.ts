import { isAgsdlReference } from "../../services/agsdl/runtimeSelection";
import { beginChatIntent, finishChatIntent } from '../../services/chatAdmission';
import { reportPersistenceIssue, clearPersistenceIssue } from "../../services/persistenceHealth";
import type {
  ChatMessage,
  ConversationQuestionnaireDraft,
  ConversationQuestionnaireState,
  PersistedContextReference,
} from "../../types";

export interface MessageImageAttachment {
  id: string;
  mimeType: string;
  dataUrl: string;
  width?: number;
  height?: number;
  createdAt: string;
}

export const EMPTY_MESSAGE_IMAGES: MessageImageAttachment[] = [];

const MESSAGE_IMAGES_STORAGE_KEY = "macro_chat_message_images";
const QUESTIONNAIRE_DRAFTS_STORAGE_KEY = "macro_chat_questionnaire_drafts";
export const COMPOSER_DRAFTS_STORAGE_KEY = "macro_chat_composer_drafts_v1";
export const UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY =
  "macro_chat_unsaved_assistant_responses_v1";

const MAX_COMPOSER_DRAFT_TEXT_LENGTH = 200_000;
const MAX_COMPOSER_DRAFT_IMAGES = 10;
const MAX_COMPOSER_DRAFT_IMAGE_DATA_URL_LENGTH = 10_000_000;
const MAX_COMPOSER_DRAFT_CONTEXT_REFS = 50;
const MAX_UNSAVED_ASSISTANT_RESPONSES = 25;
const MAX_UNSAVED_ASSISTANT_CONTENT_LENGTH = 4_000_000;
const MAX_UNSAVED_ASSISTANT_STORAGE_LENGTH = 4_000_000;
const MAX_SHORT_FIELD_LENGTH = 4_096;

export interface PersistedComposerDraft {
  text: string;
  images: MessageImageAttachment[];
  contextRefs: PersistedContextReference[];
}

const hasLocalStorage = (): boolean => typeof window !== "undefined";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const serializeBoundedUnsavedAssistantJson = (value: unknown): string | null => {
  try {
    const serialized = JSON.stringify(value);
    return serialized.length <= MAX_UNSAVED_ASSISTANT_STORAGE_LENGTH
      ? serialized
      : null;
  } catch {
    return null;
  }
};

const isBoundedString = (value: unknown, maxLength = MAX_SHORT_FIELD_LENGTH): value is string =>
  typeof value === "string" && value.length <= maxLength;

const isOptionalBoundedString = (
  value: unknown,
  maxLength = MAX_SHORT_FIELD_LENGTH,
): value is string | undefined =>
  value === undefined || isBoundedString(value, maxLength);

const isOptionalNullableBoundedString = (
  value: unknown,
  maxLength = MAX_SHORT_FIELD_LENGTH,
): value is string | null | undefined =>
  value === undefined || value === null || isBoundedString(value, maxLength);

const isFinitePositiveDimension = (value: unknown): value is number | undefined =>
  value === undefined ||
  (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100_000);

const isMessageImageAttachment = (value: unknown): value is MessageImageAttachment => {
  if (!isRecord(value)) return false;
  return (
    isBoundedString(value.id) && value.id.length > 0 &&
    isBoundedString(value.mimeType, 256) &&
    /^image\/[a-z0-9.+-]+$/.test(value.mimeType) &&
    isBoundedString(value.dataUrl, MAX_COMPOSER_DRAFT_IMAGE_DATA_URL_LENGTH) &&
    value.dataUrl.startsWith(`data:${value.mimeType};base64,`) &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value.dataUrl.slice(value.dataUrl.indexOf(",") + 1)) &&
    isFinitePositiveDimension(value.width) &&
    isFinitePositiveDimension(value.height) &&
    isBoundedString(value.createdAt, 128) && Number.isFinite(Date.parse(value.createdAt))
  );
};

const CONTEXT_REF_KINDS = new Set([
  "plan-node",
  "predicted-branch",
  "skill",
  "file",
  "source",
  "agsdl",
  "conversation",
]);

const isSkillLocation = (value: unknown): boolean =>
  isRecord(value) &&
  (value.kind === "local" || value.kind === "remote" || value.kind === "bundled") &&
  isBoundedString(value.uri);

const isSkillSource = (value: unknown): boolean =>
  isRecord(value) &&
  (value.kind === "global" || value.kind === "project") &&
  isBoundedString(value.rootPath) &&
  isOptionalBoundedString(value.namespace) &&
  isOptionalBoundedString(value.rootId) &&
  (value.priority === undefined ||
    (typeof value.priority === "number" && Number.isFinite(value.priority))) &&
  isOptionalNullableBoundedString(value.projectId) &&
  isOptionalNullableBoundedString(value.projectName) &&
  isOptionalBoundedString(value.skillRootPath);

const isPersistedContextReference = (
  value: unknown,
  resolvedConversationSources = false,
): value is PersistedContextReference => {
  if (!isRecord(value)) return false;
  if (
    !isBoundedString(value.id) ||
    !isBoundedString(value.kind, 64) ||
    !CONTEXT_REF_KINDS.has(value.kind) ||
    !isBoundedString(value.title) ||
    !isOptionalBoundedString(value.subtitle) ||
    !isOptionalNullableBoundedString(value.skillFilePath) ||
    !isOptionalBoundedString(value.contentHash) ||
    !isOptionalBoundedString(value.path) ||
    !isOptionalBoundedString(value.relativePath) ||
    !isOptionalNullableBoundedString(value.projectId) ||
    !isOptionalNullableBoundedString(value.projectName) ||
    !isOptionalBoundedString(value.snippet) ||
    !isOptionalBoundedString(value.sourceLabel) ||
    !isOptionalBoundedString(value.url) ||
    !isOptionalBoundedString(value.conversationId) ||
    !isOptionalBoundedString(value.sourceUpdatedAt) ||
    (value.kind === "conversation" &&
      (value.conversationId !== value.id || (!resolvedConversationSources && value.snippet !== undefined)))
  ) {
    return false;
  }
  if (value.kind === 'agsdl') {
    if (!isAgsdlReference(value.agsdl) || value.agsdl.id !== value.id) return false;
  }
  return (
    (value.location === undefined || isSkillLocation(value.location)) &&
    (value.source === undefined || isSkillSource(value.source))
  );
};

const parseUnsavedAssistantResponse = (value: unknown): ChatMessage | null => {
  if (!isRecord(value) || serializeBoundedUnsavedAssistantJson(value) === null) {
    return null;
  }
  if (
    !isBoundedString(value.id) ||
    !isBoundedString(value.task_id) ||
    !isBoundedString(value.conversation_id) ||
    value.role !== "assistant" ||
    !isBoundedString(value.content, MAX_UNSAVED_ASSISTANT_CONTENT_LENGTH) ||
    !isBoundedString(value.timestamp, 128) ||
    !isOptionalNullableBoundedString(value.turn_id) ||
    !isOptionalBoundedString(
      value.hidden_context,
      MAX_UNSAVED_ASSISTANT_CONTENT_LENGTH,
    ) ||
    !isOptionalBoundedString(value.persistence_error) ||
    (value.tool_traces !== undefined && !Array.isArray(value.tool_traces)) ||
    (value.provider_input_items !== undefined && !Array.isArray(value.provider_input_items)) ||
    (value.provider_turn_state !== undefined && !isRecord(value.provider_turn_state)) ||
    (value.context_refs !== undefined &&
      (!Array.isArray(value.context_refs) ||
        !value.context_refs.every(ref => isPersistedContextReference(ref))))
  ) {
    return null;
  }

  return {
    ...(value as unknown as ChatMessage),
    role: "assistant",
    persistence_state: "failed",
    persistence_error:
      typeof value.persistence_error === "string" && value.persistence_error.trim()
        ? value.persistence_error
        : "This response has not been saved.",
  };
};

/** Admission reconciliation must inspect every saved entry using the recovery codec. */
export const readUnsavedAssistantResponsesFromStorage = (): ChatMessage[] => {
  if (!hasLocalStorage()) throw new Error("Local storage is unavailable.");
  const raw = window.localStorage.getItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY);
  if (raw === null) return [];
  if (raw.length > MAX_UNSAVED_ASSISTANT_STORAGE_LENGTH) {
    throw new Error("Saved responses exceed the recovery limit. Original data preserved.");
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || Object.keys(parsed).length > MAX_UNSAVED_ASSISTANT_RESPONSES) {
    throw new Error("Invalid saved responses. Original data preserved.");
  }
  return Object.entries(parsed).map(([id, value]) => {
    const message = parseUnsavedAssistantResponse(value);
    if (!message || message.id !== id) throw new Error("Invalid saved response. Original data preserved.");
    return message;
  });
};

export const loadUnsavedAssistantResponsesFromStorage = (): ChatMessage[] => {
  if (!hasLocalStorage()) return [];
  try {
    const raw = window.localStorage.getItem(
      UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY,
    );
    if (!raw) return [];
    if (raw.length > MAX_UNSAVED_ASSISTANT_STORAGE_LENGTH) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return [];
    return Object.values(parsed)
      .slice(0, MAX_UNSAVED_ASSISTANT_RESPONSES)
      .map(parseUnsavedAssistantResponse)
      .filter((message): message is ChatMessage => message !== null);
  } catch {
    return [];
  }
};

const writeUnsavedAssistantResponsesToStorage = (
  messages: ChatMessage[],
): boolean => {
  if (!hasLocalStorage()) return false;
  try {
    if (messages.length === 0) {
      window.localStorage.removeItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY);
      return true;
    }
    const serialized = serializeBoundedUnsavedAssistantJson(
      Object.fromEntries(messages.map((message) => [message.id, message])),
    );
    if (serialized === null) return false;
    window.localStorage.setItem(UNSAVED_ASSISTANT_RESPONSES_STORAGE_KEY, serialized);
    return true;
  } catch {
    return false;
  }
};

export const saveUnsavedAssistantResponseToStorage = (message: ChatMessage): boolean => {
  try {
    const existing = readUnsavedAssistantResponsesFromStorage().filter(candidate => candidate.id !== message.id);
    const failedMessage = parseUnsavedAssistantResponse({ ...message, persistence_state: "failed" });
    if (!failedMessage || existing.length >= MAX_UNSAVED_ASSISTANT_RESPONSES) return false;
    return writeUnsavedAssistantResponsesToStorage([...existing, failedMessage]);
  } catch { return false; }
};

export const removeUnsavedAssistantResponseFromStorage = (messageId: string): boolean => {
  try {
    return writeUnsavedAssistantResponsesToStorage(
      readUnsavedAssistantResponsesFromStorage().filter(message => message.id !== messageId),
    );
  } catch { return false; }
};

export const clearUnsavedAssistantResponsesForConversations = (conversationIds: string[]): boolean => {
  try {
    const ids = new Set(conversationIds);
    return writeUnsavedAssistantResponsesToStorage(
      readUnsavedAssistantResponsesFromStorage().filter(message => !ids.has(message.conversation_id)),
    );
  } catch { return false; }
};

export const parseComposerDraft = (value: unknown, resolvedConversationSources = false): PersistedComposerDraft | null => {
  if (!isRecord(value)) return null;
  if (
    !isBoundedString(value.text, MAX_COMPOSER_DRAFT_TEXT_LENGTH) ||
    !Array.isArray(value.images) ||
    value.images.length > MAX_COMPOSER_DRAFT_IMAGES ||
    !value.images.every(isMessageImageAttachment) ||
    !Array.isArray(value.contextRefs) ||
    value.contextRefs.length > MAX_COMPOSER_DRAFT_CONTEXT_REFS ||
    !value.contextRefs.every(ref => isPersistedContextReference(ref, resolvedConversationSources))
  ) {
    return null;
  }
  return {
    text: value.text,
    images: value.images.map((image) => ({ ...image })),
    contextRefs: value.contextRefs.map((ref) => ({ ...ref })),
  };
};

class ComposerDraftValidationError extends Error {}

function validateComposerDraft(contextKey: string, draft: unknown): void {
  if (contextKey.length > MAX_SHORT_FIELD_LENGTH ||
      !['conversation:', 'context:'].some(prefix => contextKey.startsWith(prefix) && contextKey.slice(prefix.length).trim())) {
    throw new ComposerDraftValidationError(
      `Invalid composer draft context key. Original data preserved.`,
    );
  }
  const knownKeys = (value: unknown, keys: string[]): boolean =>
    isRecord(value) && Object.keys(value).every(key => keys.includes(key));
  const parsed = parseComposerDraft(draft);
  if (!parsed || !knownKeys(draft, ['text', 'images', 'contextRefs']) ||
      !parsed.images.every(image => knownKeys(image, ['id', 'mimeType', 'dataUrl', 'width', 'height', 'createdAt'])) ||
      !parsed.contextRefs.every(ref => knownKeys(ref, [
        'id', 'kind', 'title', 'subtitle', 'skillFilePath', 'contentHash', 'path', 'relativePath',
        'projectId', 'projectName', 'snippet', 'sourceLabel', 'url', 'conversationId', 'sourceUpdatedAt', 'location', 'source',
        ...(ref.kind === 'agsdl' ? ['agsdl'] : []),
      ]) && (ref.location === undefined || knownKeys(ref.location, ['kind', 'uri'])) &&
        (ref.source === undefined || knownKeys(ref.source, ['kind', 'rootPath', 'namespace', 'rootId', 'priority', 'projectId', 'projectName', 'skillRootPath'])))) {
    throw new ComposerDraftValidationError(
      `Composer draft "${contextKey}" exceeds a storage limit or has invalid content. Original data preserved.`,
    );
  }
}

function validateComposerDrafts(
  value: unknown,
): asserts value is Record<string, PersistedComposerDraft> {
  if (!isRecord(value)) {
    throw new ComposerDraftValidationError(
      "Invalid composer draft storage. Original data preserved.",
    );
  }
  for (const [contextKey, draft] of Object.entries(value)) validateComposerDraft(contextKey, draft);
}

const parseComposerDraftsJson = (
  raw: string,
): { drafts: Record<string, PersistedComposerDraft>; damaged: boolean } => {
  const parsed = JSON.parse(raw) as unknown;
  if (!isRecord(parsed)) {
    throw new ComposerDraftValidationError(
      "Invalid composer draft storage. Original data preserved.",
    );
  }

  const entries = Object.entries(parsed);
  const drafts: Array<[string, PersistedComposerDraft]> = [];
  for (const [contextKey, value] of entries) {
    const draft = contextKey && contextKey.length <= MAX_SHORT_FIELD_LENGTH
      ? parseComposerDraft(value)
      : null;
    if (!draft) continue;
    drafts.push([contextKey, draft]);
  }

  return {
    drafts: Object.fromEntries(drafts),
    damaged: drafts.length !== entries.length,
  };
};

export const loadComposerDraftsFromStorage = (): Record<
  string,
  PersistedComposerDraft
> => {
  if (!hasLocalStorage()) return {};
  try {
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    if (!raw) {
      clearPersistenceIssue(COMPOSER_DRAFTS_STORAGE_KEY);
      return {};
    }

    const parsed = parseComposerDraftsJson(raw);
    if (parsed.damaged) {
      reportPersistenceIssue(
        COMPOSER_DRAFTS_STORAGE_KEY,
        "Some stored composer drafts could not be restored. Valid drafts were recovered; the original data was preserved.",
      );
    } else {
      clearPersistenceIssue(COMPOSER_DRAFTS_STORAGE_KEY);
    }
    return parsed.drafts;
  } catch (error) {
    reportPersistenceIssue(
      COMPOSER_DRAFTS_STORAGE_KEY,
      error instanceof Error
        ? error.message
        : "The composer drafts could not be restored. The original data was preserved.",
    );
    return {};
  }
};

// Object entry order records insertion age. Always keep the newest entry on quota retry.
const writeEntriesWithEviction = (
  key: string,
  entries: Array<[string, unknown]>,
  maxEntries: number,
  maxLength = Infinity,
): void => {
  const retained = entries.slice(-maxEntries);
  // Serialized size of each `"key":value,` member, so trimming to a budget costs
  // one pass instead of re-serializing the whole map per evicted entry.
  const sizes = retained.map(([entryKey, value]) =>
    JSON.stringify(entryKey).length + (JSON.stringify(value) ?? "null").length + 2);
  let total = sizes.reduce((sum, size) => sum + size, 1);
  const trimTo = (budget: number) => {
    while (retained.length > 1 && total > budget) {
      retained.shift();
      total -= sizes.shift()!;
    }
  };
  trimTo(maxLength);
  while (true) {
    const serialized = JSON.stringify(Object.fromEntries(retained));
    if (serialized.length > maxLength) {
      if (retained.length <= 1) throw new Error("Storage entry exceeds the storage limit.");
      trimTo(Math.min(total - 1, maxLength));
      continue;
    }
    try {
      window.localStorage.setItem(key, serialized);
      return;
    } catch (error) {
      const quotaExceeded = error instanceof Error && (
        error.name === "QuotaExceededError" ||
        error.name === "NS_ERROR_DOM_QUOTA_REACHED"
      );
      if (!quotaExceeded || retained.length <= 1) throw error;
      // Shrink by a fifth per quota failure: few attempts, bounded over-eviction.
      trimTo(Math.min(total - 1, Math.floor(serialized.length * 0.8)));
    }
  }
};

/** Unlike UI recovery, admission must inspect the whole document or refuse. */
export const readComposerDraftsFromStorage = (): Record<string, PersistedComposerDraft> => {
  if (!hasLocalStorage()) throw new Error('Composer storage is unavailable.');
  const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
  if (raw === null) return {};
  const parsed: unknown = JSON.parse(raw);
  validateComposerDrafts(parsed);
  return parsed;
};

let composerWrites: Promise<boolean> = Promise.resolve(true);
let composerWriterGeneration = 0;
let composerWriterRetired = false;
let confirmedComposerWrite: Promise<boolean> | undefined;

// Only plain text snapshots have the same shape in memory and on disk.
// Check the actual bytes too, since another window may have changed storage.
export const isConfirmedComposerTextSnapshot = (
  drafts: Record<string, { text: string; images: readonly unknown[]; contextRefs: readonly unknown[] }>,
): boolean => {
  if (confirmedComposerWrite !== composerWrites ||
      Object.values(drafts).some(draft => draft.images.length || draft.contextRefs.length)) return false;
  try {
    return window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY) === JSON.stringify(drafts);
  } catch {
    return false; // Let the writer handle unavailable storage and report failures.
  }
};
const composerFailedContexts = new Set<string>();
export const activateComposerDraftWriter = (): void => {
  composerWriterRetired = false;
  composerWriterGeneration += 1;
  confirmedComposerWrite = undefined;
};
export const drainComposerDraftWrites = async (conversationId?: string): Promise<void> => {
  let pending: Promise<boolean>;
  do {
    pending = composerWrites;
    await pending;
  } while (pending !== composerWrites);
  if (conversationId === undefined ? composerFailedContexts.size > 0 : composerFailedContexts.has(`conversation:${conversationId}`)) {
    throw new Error('The composer draft has not been saved. Keep this session open.');
  }
};
export const retireComposerDraftWriter = async (): Promise<void> => {
  composerWriterRetired = true;
  composerWriterGeneration += 1;
  confirmedComposerWrite = undefined;
  let pending: Promise<boolean>;
  do { pending = composerWrites; await pending; } while (pending !== composerWrites);
};

export const saveComposerDraftsToStorage = (
  draftsByContextKey: Record<string, PersistedComposerDraft>,
  removedKeys: readonly string[] = [],
): Promise<boolean> => {
  // Snapshot synchronous setters before another edit can mutate their values.
  const next = structuredClone(draftsByContextKey);
  const generation = composerWriterGeneration;
  const affected = new Set(Object.keys(next));
  const assertOwner = () => {
    if (composerWriterRetired || generation !== composerWriterGeneration) {
      throw new Error('Composer draft owner has retired.');
    }
  };
  const write = composerWrites.then(async () => {
    assertOwner();
    const previous = readComposerDraftsFromStorage();
    Object.keys(previous).forEach(key => affected.add(key));
    const rejected = new Map<string, ComposerDraftValidationError>();
    for (const [key, draft] of Object.entries(next)) {
      try {
        validateComposerDraft(key, draft);
      } catch (error) {
        if (!(error instanceof ComposerDraftValidationError)) throw error;
        rejected.set(key, error);
        // Keep the last saved value for this draft. Other contexts can still be saved.
        if (Object.hasOwn(previous, key)) next[key] = previous[key];
        else delete next[key];
      }
    }
    if (rejected.size > 0) {
      // Only explicit removals are safe when the incoming snapshot was incomplete.
      const removals = new Set(removedKeys);
      for (const [key, draft] of Object.entries(previous)) {
        if (!Object.hasOwn(next, key) && !removals.has(key)) next[key] = draft;
      }
    }
    const changed = [...new Set([...Object.keys(previous), ...Object.keys(next)])]
      .filter(key => JSON.stringify(previous[key]) !== JSON.stringify(next[key]));
    const admissions = [];
    for (const key of changed) {
      if (!key.startsWith('conversation:')) continue;
      // Native classification preserves project/task scopes and deleted-chat
      // copy cleanup. A context without a conversation grants no chat authority.
      admissions.push({ key, admission: await beginChatIntent({
        conversationId: key.slice('conversation:'.length), kind: 'recovery', id: 'composer-draft',
      }, Object.hasOwn(next, key) ? 'retain' : 'remove') });
    }
    assertOwner();
    if (changed.length > 0) window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(next));
    // Copy removal precedes its receipt; a lost ACK leaves a durable blocker.
    for (const { key, admission } of admissions) {
      if (!Object.hasOwn(next, key)) await finishChatIntent(admission);
    }
    composerFailedContexts.clear();
    for (const key of rejected.keys()) composerFailedContexts.add(key);
    const firstError = rejected.values().next().value;
    if (firstError) {
      reportPersistenceIssue(COMPOSER_DRAFTS_STORAGE_KEY, firstError.message);
      return false;
    }
    clearPersistenceIssue(COMPOSER_DRAFTS_STORAGE_KEY);
    return true;
  }).catch(error => {
    affected.forEach(key => composerFailedContexts.add(key));
    reportPersistenceIssue(COMPOSER_DRAFTS_STORAGE_KEY,
      error instanceof ComposerDraftValidationError ? error.message
        : 'The composer draft could not be saved. Keep this session open.');
    return false;
  });
  composerWrites = write;
  void write.then(saved => {
    if (saved && generation === composerWriterGeneration && composerWrites === write) {
      confirmedComposerWrite = write;
    }
  });
  return write;
};

const isQuestionnaireDraft = (
  value: unknown,
): value is ConversationQuestionnaireDraft => {
  if (!isRecord(value)) {
    return false;
  }

  return (
    (value.mode === undefined ||
      value.mode === "pending_reply" ||
      value.mode === "editing_response") &&
    typeof value.assistantMessageId === "string" &&
    (value.responseMessageId === undefined ||
      typeof value.responseMessageId === "string") &&
    typeof value.currentStepIndex === "number" &&
    isRecord(value.answersByStepId) &&
    isRecord(value.draftTextByStepId)
  );
};

/** Admission reads must preserve an unknown document instead of certifying it empty. */
export const readQuestionnaireDraftsFromStorage = (): Record<string, ConversationQuestionnaireDraft> => {
  if (!hasLocalStorage()) throw new Error('Questionnaire storage is unavailable.');
  const raw = window.localStorage.getItem(QUESTIONNAIRE_DRAFTS_STORAGE_KEY);
  if (raw === null) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !Object.values(parsed).every(isQuestionnaireDraft)) {
    throw new Error('Saved questionnaire drafts are invalid. Original data preserved.');
  }
  return parsed as Record<string, ConversationQuestionnaireDraft>;
};

export const loadQuestionnaireDraftsFromStorage = (): Record<string, ConversationQuestionnaireDraft> => {
  if (!hasLocalStorage()) return {};
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(QUESTIONNAIRE_DRAFTS_STORAGE_KEY) ?? '{}');
    return isRecord(parsed) ? Object.fromEntries(Object.entries(parsed).filter(([, value]) => isQuestionnaireDraft(value))) as Record<string, ConversationQuestionnaireDraft> : {};
  } catch { return {}; }
};

let questionnaireWrites: Promise<void> = Promise.resolve();
let questionnaireWriterGeneration = 0;
let questionnaireWriterRetired = false;
export const activateQuestionnaireDraftWriter = (): void => { questionnaireWriterRetired = false; questionnaireWriterGeneration += 1; };
export const retireQuestionnaireDraftWriter = async (): Promise<void> => {
  questionnaireWriterRetired = true;
  questionnaireWriterGeneration += 1;
  await drainQuestionnaireDraftWrites();
};
export const drainQuestionnaireDraftWrites = async (): Promise<void> => {
  let pending: Promise<void>;
  do { pending = questionnaireWrites; await pending.catch(() => undefined); } while (pending !== questionnaireWrites);
};

export const saveQuestionnaireDraftsToStorage = (
  draftsByConversationId: Record<string, ConversationQuestionnaireDraft>,
): Promise<void> => {
  const next = structuredClone(draftsByConversationId);
  const generation = questionnaireWriterGeneration;
  const assertOwner = () => {
    if (questionnaireWriterRetired || generation !== questionnaireWriterGeneration) throw new Error('Questionnaire draft owner has retired.');
  };
  const write = questionnaireWrites.catch(() => undefined).then(async () => {
    assertOwner();
    const previous = readQuestionnaireDraftsFromStorage();
    const changed = [...new Set([...Object.keys(previous), ...Object.keys(next)])]
      .filter(id => JSON.stringify(previous[id]) !== JSON.stringify(next[id]));
    const admissions = [];
    for (const conversationId of changed) {
      admissions.push({ conversationId, admission: await beginChatIntent({ conversationId,
        kind: 'recovery', id: 'questionnaire-draft' }, Object.hasOwn(next, conversationId) ? 'retain' : 'remove') });
    }
    assertOwner();
    window.localStorage.setItem(QUESTIONNAIRE_DRAFTS_STORAGE_KEY, JSON.stringify(next));
    for (const { conversationId, admission } of admissions) {
      if (!Object.hasOwn(next, conversationId)) await finishChatIntent(admission);
    }
    clearPersistenceIssue(QUESTIONNAIRE_DRAFTS_STORAGE_KEY);
  });
  questionnaireWrites = write;
  // Existing synchronous UI setters remain optimistic; their durable writer is
  // admitted and joined separately. Failed writes remain visible to reconciliation.
  void write.catch(() => reportPersistenceIssue(QUESTIONNAIRE_DRAFTS_STORAGE_KEY,
    "The questionnaire draft could not be saved. Keep this session open."));
  return write;
};

export const MAX_MESSAGE_IMAGES_STORAGE_LENGTH = 40_000_000;
const MAX_MESSAGES_WITH_IMAGES = 2_000;

const parseMessageImages = (raw: string, recover = false, bounded = true): Record<string, MessageImageAttachment[]> => {
  if (bounded && raw.length > MAX_MESSAGE_IMAGES_STORAGE_LENGTH) throw new Error("Stored message images exceed the recovery limit. Original data preserved.");
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("Invalid stored message images. Original data preserved.");
  const entries = Object.entries(parsed);
  if (bounded && entries.length > MAX_MESSAGES_WITH_IMAGES) throw new Error("Too many stored message images. Original data preserved.");
  const valid: Array<[string, MessageImageAttachment[]]> = [];
  let damaged = false;
  for (const [key, images] of entries) {
    if (!key || !isBoundedString(key) || !Array.isArray(images) || images.length > MAX_COMPOSER_DRAFT_IMAGES) {
      damaged = true;
      continue;
    }
    const recovered = images.filter(isMessageImageAttachment);
    if (recovered.length !== images.length) damaged = true;
    if (recovered.length > 0 || images.length === 0) valid.push([key, recovered]);
  }
  if (damaged) {
    if (!recover) throw new Error("Invalid stored message images. Original data preserved.");
    reportPersistenceIssue(MESSAGE_IMAGES_STORAGE_KEY, "Some stored message images are invalid. Valid images were recovered; the invalid entries will be discarded on the next save.");
  }
  return Object.fromEntries(valid);
};

export const loadMessageImagesFromStorage = (): Record<string, MessageImageAttachment[]> => {
  if (!hasLocalStorage()) return {};
  try {
    const raw = window.localStorage.getItem(MESSAGE_IMAGES_STORAGE_KEY);
    clearPersistenceIssue(MESSAGE_IMAGES_STORAGE_KEY);
    const images = raw === null ? {} : parseMessageImages(raw, true);
    return images;
  } catch (error) {
    reportPersistenceIssue(MESSAGE_IMAGES_STORAGE_KEY, String(error));
    return {};
  }
};

export const saveMessageImagesToStorage = (
  imagesByMessageId: Record<string, MessageImageAttachment[]>,
): boolean => {
  if (!hasLocalStorage()) return false;
  try {
    const serialized = JSON.stringify(imagesByMessageId);
    parseMessageImages(serialized, false, false);
    writeEntriesWithEviction(
      MESSAGE_IMAGES_STORAGE_KEY,
      Object.entries(imagesByMessageId),
      MAX_MESSAGES_WITH_IMAGES,
      MAX_MESSAGE_IMAGES_STORAGE_LENGTH,
    );
    clearPersistenceIssue(MESSAGE_IMAGES_STORAGE_KEY);
    return true;
  } catch (error) {
    reportPersistenceIssue(MESSAGE_IMAGES_STORAGE_KEY, String(error));
    return false;
  }
};

export const setQuestionnaireDraftForConversation = (
  draftsByConversationId: Record<string, ConversationQuestionnaireDraft>,
  conversationId: string,
  draft: ConversationQuestionnaireDraft,
): Record<string, ConversationQuestionnaireDraft> => ({
  ...draftsByConversationId,
  [conversationId]: draft,
});

export const clearQuestionnaireDraftsForConversations = (
  draftsByConversationId: Record<string, ConversationQuestionnaireDraft>,
  conversationIds: string[],
): Record<string, ConversationQuestionnaireDraft> => {
  if (conversationIds.length === 0) {
    return draftsByConversationId;
  }
  const next = { ...draftsByConversationId };
  conversationIds.forEach((conversationId) => {
    delete next[conversationId];
  });
  return next;
};

export const setActiveQuestionnaireDraftStep = (
  draftsByConversationId: Record<string, ConversationQuestionnaireDraft>,
  activeQuestionnaire: ConversationQuestionnaireState,
  stepIndex: number,
): Record<string, ConversationQuestionnaireDraft> =>
  setQuestionnaireDraftForConversation(
    draftsByConversationId,
    activeQuestionnaire.conversationId,
    {
      mode: activeQuestionnaire.mode,
      assistantMessageId: activeQuestionnaire.assistantMessageId,
      responseMessageId: activeQuestionnaire.responseMessageId,
      currentStepIndex: stepIndex,
      answersByStepId: { ...activeQuestionnaire.answersByStepId },
      draftTextByStepId: { ...activeQuestionnaire.draftTextByStepId },
    },
  );
