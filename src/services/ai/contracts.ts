import type { ChatIntentReceipt, ChatWorkPhase, ProviderAdmission } from '../ipc/chatAdmission';
import type { AppMode, ChatCompletionReason, GenerationAttempt, MCPTool, ProjectMount, ProviderTurnState, ReasoningEffort, ReasoningTransportMode, ToolTrace } from '../../types';
import type { InternalAgentProfile } from '../internalAgentProfile';
import type { ImageContextMetadata } from '../contextTokenEstimation';
import type { WebSearchOptions } from '../webSearch';

export type ToolErrorKind = 'validation' | 'execution' | 'permission' | 'aborted' | 'uncertain';

export interface StreamMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: StreamMessageContent;
  image_metadata?: ImageContextMetadata[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  provider_input_items?: unknown[];
  provider_turn_state?: ProviderTurnState;
}

export type StreamMessageContent =
  | string
  | Array<
    | { type: 'text'; text: string }
    | { type: 'image_url'; image_url: { url: string } }
  >;

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolResult {
  blocks?: import('../../shared/toolResultContent').ToolResultBlock[];
  tool_call_id: string;
  content: string;
  tool_name?: string;
  is_error: boolean;
  error_kind?: ToolErrorKind;
}

export interface StreamCompletionResult {
  visibleContent: string;
  toolTraces: ToolTrace[];
  hiddenContext?: string;
  providerInputItems?: unknown[];
  providerTurnState?: ProviderTurnState;
  completionReason?: StreamCompletionReason;
  /** Last contiguous provider delta range, captured only at an explicit stop. */
  interruptedProviderText?: string;
  generationAttempts?: GenerationAttempt[];
}

export type { GenerationAttempt } from '../../types';

export interface LiveStreamContextSnapshot {
  version: number;
  visibleContent: string;
  visibleContentLength: number;
  /** Excludes local system chunks and tool results. */
  providerDeltaText?: string;
  toolTraces: ToolTrace[];
  hiddenContext?: string;
  providerInputItems?: unknown[];
  providerTurnState?: ProviderTurnState;
}

export type StreamCompletionReason = ChatCompletionReason;

export type StreamTimelinePhase =
  | 'send_requested'
  | 'messages_ready'
  | 'compaction_done'
  | 'provider_stream_start_requested'
  | 'backend_task_started'
  | 'provider_request_sent'
  | 'auth_ready'
  | 'auth_refreshed'
  | 'first_provider_event'
  | 'first_token'
  | 'done'
  | 'error';

export interface StreamTimelineEvent {
  request_id: string;
  provider_id: string;
  provider_type: string;
  phase: StreamTimelinePhase | string;
  elapsed_ms: number;
}

export interface ToolResultResolution {
  blocks?: import('../../shared/toolResultContent').ToolResultBlock[];
  kind: 'result';
  result: string;
  isError?: boolean;
  errorKind?: ToolResult['error_kind'];
  toString?: () => string;
}

export interface ToolInterruptResolution {
  kind: 'interrupt';
  result: string;
  visibleContent: string;
  hiddenContext?: string;
}

export type ToolCallResolution = ToolResultResolution | ToolInterruptResolution;

export type StreamingFollowUpCompactionReason = 'tool_results';

export interface StreamingFollowUpCompactionRequest {
  reason: StreamingFollowUpCompactionReason;
  messages: StreamMessage[];
  turnCount: number;
  toolResultCount: number;
}

export interface StreamingFollowUpCompactionResult {
  messages: StreamMessage[];
  compacted?: boolean;
}

export interface StreamingChatOptions {
  /** Opt-in for resident execution; ordinary chat keeps its transport strategy. */
  executionPolicy?: 'native-serial';
  /** Provisional Agent checkpoint; durability belongs to the terminal transaction. */
  onExecutionMessages?: (messages: readonly StreamMessage[]) => void;
  nativeExecution?: {
    /** Names from the captured Configuration.tools, mapped to qualified Macro IDs. */
    toolAliases?: readonly { readonly name: string; readonly toolId: string }[];
    /** Captured publication protocol, offered only to the resident native profile. */
    publication?: { readonly choices: readonly string[] };
    beforeRequest(requestId: string, request?: import('../ipc/ai').AiStreamChatInput): Promise<'registered' | 'duplicate'>;
    /** Private resident dispatch preserves the same request and shared native transport. */
    dispatch?: (request: import('../ipc/ai').AiStreamChatInput) => Promise<void>;
    requestEnded(requestId: string): Promise<void>;
    visibleMessage(requestId: string, text: string): Promise<void>;
  };
  /** Owns exact decoding, validation and durable dispatch before any JSON.parse. */
  onRawToolCall?: (call: ToolCall) => Promise<ToolCallResolution>;
  providerAdmission: ProviderAdmission;
  /** Local receipts for steers already included in this request, never provider content. */
  providerSteerReceipts?: () => ChatIntentReceipt[];
  sessionId?: string;
  conversationId?: string;
  mode?: AppMode;
  internalAgentProfile?: InternalAgentProfile | null;
  providerId: string;
  providerType: string;
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort | null;
  reasoningTransportMode?: ReasoningTransportMode;
  messages: StreamMessage[];
  onToken: (token: string) => void;
  onComplete: (result: StreamCompletionResult) => void;
  onError: (error: Error) => void;
  onTimeline?: (event: StreamTimelineEvent) => void;
  onToolTracesUpdate?: (toolTraces: ToolTrace[]) => void;
  onLiveContextUpdate?: (snapshot: LiveStreamContextSnapshot) => void;
  onGenerationAttemptsUpdate?: (attempts: GenerationAttempt[]) => Promise<void> | void;
  onGenerationAttemptProgress?: (attempt: GenerationAttempt) => void;
  signal?: AbortSignal;
  // Tool calling options
  enableWebSearch?: boolean;
  enableWebFetch?: boolean;
  webSearchOptions?: WebSearchOptions;
  mcpTools?: MCPTool[];
  onToolCall?: (
    toolName: string,
    args: Record<string, unknown>,
    toolCallId?: string,
  ) =>
    | Promise<ToolCallResolution | string | void>
    | ToolCallResolution
    | string
    | void;
  onToolResult?: (toolName: string, result: string) => void;
  onBeforeFollowUpRequest?: (
    request: StreamingFollowUpCompactionRequest,
  ) =>
    | Promise<StreamingFollowUpCompactionResult | StreamMessage[] | void>
    | StreamingFollowUpCompactionResult
    | StreamMessage[]
    | void;
  consumePendingSteers?: () => StreamMessage[];
  hasPendingSteers?: () => boolean;
  preparePendingSteers?: (requestId: string) => StreamMessage[] | Promise<StreamMessage[]>;
  onSteerRequestEnded?: (requestId: string) => void | Promise<void>;
  isRequestCurrent?: () => boolean;
  fileToolContext?: Array<{
    title: string;
    source: string;
    path?: string;
    snippet?: string;
    content?: string;
  }>;
  allowedToolIds?: string[];
  architectProject?: boolean;
  skillToolIds?: string[];
  runnableSkillToolIds?: string[];
  copilotSendTimeoutMs?: number | null;
  workspacePath?: string | null;
  defaultWorkspacePath?: string | null;
  projectMounts?: ProjectMount[];
  virtualRootEnabled?: boolean;
  focusedProjectId?: string | null;
  showToolTraces?: boolean;
  guidedToolRetry?: {
    requiredToolNames: string[];
    retrySystemPrompt: string;
    maxRetries?: number;
  };
  maxTurns?: number | null;
}

export interface StreamingTurnResult {
  /** Native journal receipt, or failure to obtain it. Never sent to a provider. */
  admissionOutcome?: ChatWorkPhase | 'unavailable';
  content: string;
  /** Provider-visible text without reasoning, when the native transport separates it. */
  visibleText?: string;
  toolCalls: ToolCall[];
  completionReason?: StreamCompletionReason;
  providerInputItems?: unknown[];
  providerTurnState?: ProviderTurnState;
  reasoningSummary?: string;
  toolTraces?: ToolTrace[];
  hiddenContext?: string;
}
