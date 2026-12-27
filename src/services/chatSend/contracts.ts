import type { ChatAdmissionContext, ChatIntentReceipt, ProviderAdmission } from '../ipc/chatAdmission';
import type {
  AppMode, ChatMessage, ProviderConfig,
  ReasoningEffort,
} from '../../types';
import type { AssistantStreamLaunch, PrepareAssistantStreamParams } from '../chatStreamContracts';
import type { ChatTurnRuntime } from '../chatTurnRuntime';
import type { ChatPersistenceAdapters } from '../chatPersistenceService';
import type { ScopedModelSelection, ScopedTurnConfiguration } from '../configurationClient';
import type { ServiceError } from '../contracts/errors';
import type { InternalAgentProfile } from '../internalAgentProfile';
import type { ProjectExecutionContext } from '../projectExecutionContext';

// Structural attachment contract; the UI's existing attachment type satisfies it.
export interface SendImage {
  id: string;
  mimeType: string;
  dataUrl: string;
  width?: number;
  height?: number;
  createdAt: string;
}

export interface ChatSendInput {
  conversationId: string;
  content: string;
  images?: SendImage[];
  internalAgentProfile?: InternalAgentProfile | null;
  hiddenContext?: string;
  providerInputItems?: unknown[];
  contextRefs?: ChatMessage['context_refs'];
  /** Stable identity used to reconcile a deferred send after a restart. */
  submissionTurnId?: string;
  /** Captured local questionnaire receipt; never persisted or sent to a provider. */
  questionIntent?: ChatIntentReceipt;
  pilotTarget?: {
    mode: 'Chat' | 'Architect';
    actionToken: symbol;
    beforeEffect?: () => Promise<void>;
    expectedModel?: { providerId: string; modelId: string; reasoningEffort: ReasoningEffort | null };
    beforeAssistantPrepare?: () => Promise<void>;
    beforeAssistantStart?: (assistant: ChatMessage) => Promise<void>;
    onAssistantStarted?: (assistant: ChatMessage) => Promise<void>;
  };
  /** Resume preparation for this durable user message, without appending it again. */
  persistedUserMessage?: ChatMessage;
  /** Predetermined identity for a durable direction whose DB acknowledgement may be lost. */
  userMessageId?: string;
}

/** Captured synchronously by the UI adapter, before invoking sendMessage. */
export interface ChatSendSnapshot {
  modelSelectionCaptured?: boolean;
  mode: AppMode;
  blueprintId?: string;
  executionContext: ProjectExecutionContext;
  composerContextRefs: ChatMessage['context_refs'];
  composerRevision: number;
  provider: {
    selectedProviderId: string | null;
    selectedModelId: string | null;
    selectedReasoningEffort: ReasoningEffort | null;
    isLoading: boolean;
    providerConfigs: ProviderConfig[];
  };
}

export type ChatSendResult = {
  status: 'sent'; conversationId: string; turnId: string;
  userMessageId: string; assistantMessageId: string | null;
} | {
  status: 'cancelled'; conversationId: string; turnId: string;
  userMessageId: null; assistantMessageId: null;
};

export interface SendLease {
  sessionId: string;
  turnId: string;
  abortController: AbortController;
}

export type ChatSendOwner = Pick<ChatTurnRuntime,
  'read' | 'set' | 'update' | 'latestSession' | 'rememberSession' | 'transfer' | 'forgetSession' | 'track'>;

export interface SendModel {
  providerId: string;
  providerType: string;
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort | null;
}

export type StartSendStream = PrepareAssistantStreamParams & Pick<AssistantStreamLaunch,
  'sessionId' | 'assistantMessage' | 'abortController' | 'pilotActionToken' | 'completeMetadata'>;

/** Ports expose domain operations, never a store or a generic state getter. */
export interface ChatSendPorts<Launch> {
  owner: ChatSendOwner;
  admission: {
    begin(conversationId: string, turnId: string, attemptId: string): Promise<Exclude<ProviderAdmission, { kind: 'utility' }>>;
    closePreparation(context: ChatAdmissionContext, conversationId: string): Promise<void>;
    handoffQuestion(context: ChatAdmissionContext, conversationId: string, responseMessageId: string, receipt: ChatIntentReceipt): Promise<void>;
  };
  messages: {
    persistence: ChatPersistenceAdapters;
    assertUserWrite?(conversationId: string, contextRefs: ChatMessage["context_refs"]): void;
    onUserPersisted?(message: ChatMessage): void | Promise<void>;
    beforeAssistantStart?(assistant: ChatMessage): void | Promise<void>;
    canDeleteAfter?(conversationId: string): boolean;
    readUser?(conversationId: string, messageId: string): Promise<ChatMessage | undefined>;
    onAssistantStarted?(assistant: ChatMessage): void | Promise<void>;
    /** Must fail before writing text or acknowledging the composer. */
    saveImages?(messageId: string, images: SendImage[]): void;
    ensureLoaded(conversationId: string): Promise<void>;
    list(conversationId: string): readonly ChatMessage[];
    hasInterruptedApproval(conversationId: string): boolean;
    clearApprovalRecovery(conversationId: string): Promise<void>;
  };
  preparation: {
    authorizePilotEffect?(conversationId: string): Promise<void>;
    assertCanSend(conversationId: string): void;
    isDeleted(conversationId: string): boolean;
    createSessionId(): string;
    createTurnId(): string;
    onTurnCaptured?(conversationId: string, lease: SendLease): void;
    isBlueprintCurrent?(blueprintId: string, conversationId: string): boolean;
    generateMetadata(params: SendModel & { providerAdmission: ProviderAdmission; signal: AbortSignal; conversationId: string; firstUserContent: string }): Promise<void>;
  };
  configuration: {
    load(params: { conversationId: string; projectIds: string[]; focusProjectId: string | null; mode: AppMode }): Promise<ScopedTurnConfiguration | null>;
    selectScoped(config: ScopedTurnConfiguration | null, snapshot: ChatSendSnapshot, profile?: InternalAgentProfile | null): ScopedModelSelection | null;
    hasAuthSession(provider: ProviderConfig): boolean;
    resolveApiKey(providerId: string): Promise<string | undefined>;
    supportsNativeToolCalling(providerId: string, modelId: string): boolean;
  };
  projection: {
    persistSelection(mode: AppMode, conversationId: string): void;
    publishUser(message: ChatMessage, context: { images?: SendImage[]; contextRefs: ChatMessage['context_refs']; clearComposerRevision?: number }): void;
    publishAssistant(message: ChatMessage, mode: AppMode): void;
    clearSecurity(conversationId: string): void;
    approvalRecoveryError(message: string): void;
    launchError(conversationId: string, sessionId: string, assistantMessageId: string | null, error: ServiceError): { applied: boolean };
    sendError(message: string): void;
    timeline(phase: string, context: Record<string, unknown>): void;
  };
  stream: {
    prepare(params: PrepareAssistantStreamParams): Promise<Launch>;
    releasePrepared?(launch: Launch): void;
    start(params: StartSendStream, launch: Launch): void | Promise<void>;
  };
}
