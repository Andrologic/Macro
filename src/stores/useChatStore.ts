import { selectedBlueprintForConversation, useArchitectLibraryStore } from "./useArchitectLibraryStore";
import { agsdlSessionKey, useAgsdlStore } from "./useAgsdlStore";
import { architectLibrary } from "../services/ipc/architectLibrary";
import { isAgsdlChatContextCurrent, resolveAgsdlSelectionPath } from "./agsdl/selectionRevision";
import { MACRO_AI_DEFAULT_MODEL_ID, MACRO_AI_PROVIDER_ID } from "../config/macroAi";
import { demoWorkflowJourney } from '../services/operateWorkspace';
import {
  getConversationFallbackTitle,
  getConversationFallbackDescription,
  extractJsonObjectFromModelOutput,
  extractMetadataFromModelOutput,
  normalizeManualFeatureSlugInput,
  extractManualFeatureMetadataFromModelOutput,
  buildManualFeatureFallbackMetadata,
} from "./chat/chatMetadataTransforms";
import { assertRuntimeSelectionDestination, isAgsdlReference } from "../services/agsdl/runtimeSelection";
import { assertLegacyTaskOwnership, isWorkflowTaskOwned } from '../services/workflowTaskOwnership';
import { hasMultipleAgsdlContexts, persistableContextRefs, rebindAgsdlContextRefs, submissionHiddenContext } from "../services/chat/composerSubmission";
import { agsdlContextForModel } from "../services/agsdl/chatContextPayload";
import { prepareChatMessages, isStandaloneImplementTask, sanitizeAssistantContentForModel, isFileContextRef, getFileRefPath, getImageContextMetadata, type ChatMessagePreparationPorts } from "../services/chatMessagePreparation";
import { activateArchiveReaders, retireArchiveReaders, withArchiveReadersPaused } from '../services/conversationPortableArchive';
import { copyRestoredImages, formatRestoredCopyTitle } from '../services/restoredConversationCopy';
import { isBrowserRuntimeBridgeEnabled } from '../services/tauriRuntimeBridge';
import { loadArchiveMessageImages, releaseArchiveImages, archiveImageConversation, isArchiveImage, prepareArchiveImages, ownArchiveRequestResources } from '../services/archiveImages';
import { prepareArchiveContext } from '../services/archiveContext';
import { buildMessageUpdateParams } from '../services/ipc/conversations';
import { responseOptions } from '../services/chatResponsePayload';
import { readQueuedSubmissions } from './chat/chatQueuedSubmissions';
import type { ProviderAdmission } from '../services/ipc/chatAdmission';
import { ensureChatBrowser, beginChatAdmission, closeChatPreparation, finishChatResponse, retireChatBrowser, beginChatIntent, finishChatIntent, reserveChatResponse, responseCopyAdmission, recoverChatResponse, discardChatResponseCopy } from '../services/chatAdmission';
import { buildProviderInputItemsFromContent } from '../services/ai/responsesCodec';
import { acknowledgeDisplayedConversation } from '../services/conversationManagementService';
import { getConflictAssistantContext, clearConflictAssistantContext, isConflictAssistantContextAllowed, revalidateConflictAssistantContext, scopeConflictAssistantExecutionContext } from '../services/conflictAssistantContext';
import { type LifecycleContext, createLifecycleScope, isLifecycleStopped } from '../services/lifecycleScope';
import type { PendingToolApprovalResolution } from "../services/chatToolExecutionContracts";
import { createChatToolExecution } from "../services/chatToolExecution";
import { chatToolInvocationJournal } from "../services/chatToolInvocationJournal";
import { prepareAssistantStreamLaunch as prepareChatRequest } from "../services/chatRequestPreparation";
import { canOfferChatPrivateCall } from "../services/chatPrivateCall";
import { retryAssistantPersistence } from "../services/chatAssistantPersistenceRuntime";
import { sendMessage as sendChatMessage } from "../services/chatSend/sendMessage";
import { resolveConversationContextSources } from "../services/conversationContextSource";
import type { ChatSendSnapshot } from "../services/chatSend/contracts";
import { composeChatStreamCompaction } from "../composition/chatStreamComposition";
import { cloneProviderInputItems, cloneStreamMessage, normalizeMessagesForProviderContext, shouldCountProviderInputItemsForContext } from "../services/chatStreamCompactionMessages";
import { createChatTurnRuntime, ChatTurnSupersededError } from "../services/chatTurnRuntime";
import { createAssistantStreamRuntime } from "../services/chatAssistantStreamRuntime";
import { MCP_DISCOVERY_DEFINITIONS, shouldDiscoverMcpTools } from '../services/mcp/toolDiscovery';
import type { AssistantStreamLaunch, PrepareAssistantStreamParams, FrozenToolCallContext, StreamContextDiagnosticsBaseline, ChatRequestResources } from "../services/chatStreamContracts";
import { create } from "zustand";
import { persistToolApprovalRecovery, restoreToolApprovalRecovery, loadToolApprovalRecoveryMarkers, drainToolApprovalRecoveryWrites } from "../services/toolApprovalRecovery";
import {
  AppMode,
  AgentType,
  AgentCodeCheckpoint,
  AgentCodeCheckpointFile,
  AgentCodeReplayPreview,
  ChatMessage,
  ConversationApprovalGrant,
  ConversationQuestionnaireDraft,
  ConversationQuestionnaireState,
  ConversationRuntimeState,
  StandaloneTaskLaunchProgress,
  StandaloneTaskLaunchStep,
  ContextCompactionKind,
  ContextFootprint,
  ContextFootprintReason,
  ContextRefKind,
  ContextReference,
  Conversation,
  ConversationCompactionState,
  CompactionPass,
  CompactionSummarySource,
  MCPTool,
  PendingToolApproval,
  PersistedContextReference,
  PlanNode,
  PredictedBranch,
  ProviderTurnState,
  ReasoningEffort,
  SkillManifest,
  SkillPermissionSnapshot,
  SkillTurnFeedback,
  StandaloneTaskKind,
  ToolRiskLevel,
  ToolTrace,
  WorkspaceFileReference,
} from "../types";
import { isChatAdmissionFailure, toServiceError } from "../services/contracts/errors";
import { isAppShutdownGateActive } from "../services/appShutdownGate";
import {
  assertPilotConversationActionAllowed,
  assertPilotTaskActionAllowed,
} from '../services/macroPilot/actionReservations';
import i18n from "../i18n";
import { SUPPORTED_LANGUAGE_CODES } from "../i18n/languages";
import { loadTranslation } from "../i18n/resources";
import { createKeyedSerialQueue } from "../services/serialQueue";
import {
  isContextOverflowErrorLike,
} from "../services/contextOverflow";
import { providerHasCredentials, useProviderStore } from "./useProviderStore";
import { useCitationsStore } from "./useCitationsStore";
import type { Citation, SourcePassageKind } from "./useCitationsStore";
import { useConversationArchiveStore } from "./useConversationArchiveStore";
import {
  cancelStream,
  streamChat,
  sendChatNonStreaming,
  estimateCopilotSerializedPayloadTokens,
  estimateChatCompletionSerializedPayloadTokens,
  type LiveStreamContextSnapshot,
  type StreamCompletionResult,
  type StreamMessage,
  type ToolCallResolution,
} from "../services/streamingChat";
import {
  filterSkillToolsForAvailability,
  getSkillToolIdsForRequest,
  handleSkillToolCall,
} from "../services/skills/chatIntegration";
import { formatConversationFilePage, readConversationFileBody } from "../services/conversationFileTool";
import {
  buildSpilledToolResultPreview,
  preserveToolResultContent,
  ToolResultPreservationError,
  shouldSpillToolResult,
} from "../services/toolResultArtifacts";
import { getStreamingWebSearchConfig } from "../services/webSearchSettings";

import { handleConfigVirtualScopeToolCall } from "../services/configVirtualScope";

import { useToolsStore } from "./useToolsStore";
import { useSkillsStore } from "./useSkillsStore";
import { useAppStore } from "./useAppStore";
import { useTaskStore, type ImplementTask } from "./useTaskStore";
import {
  getImplementAgentToolPolicy,
  getToolModePolicy as getLocalToolModePolicy,
  isGitToolId, isRepositoryToolId,
  isToolAllowedForImplementAgent,
  restrictPreviewTools,
} from "../services/toolModePolicy";
import { resolveProjectExecutionMode } from '../services/projectExecutionMode';
import {
  MODE_PROMPT_KEYS_BY_MODE,
  loadPreference,
  PREF_KEYS,
  savePreference,
} from "../services/preferences";
import { loadMetadataModelConfig } from "../services/metadataModelPreference";
import { type ChatMaxTurnsPreference } from "../services/chatTurnLimits";
import { useTerminalStore } from "./useTerminalStore";
import { devLogger } from "../utils/devLogger";
import {
  canUseRemoteKernel,
  getRemoteToolModePolicy,
} from "../services/remoteKernelApi";
import * as tauriIpc from "../services/tauriIpc";
import {
  applyScopedToolRestrictions,
  loadScopedTurnConfiguration,
  resolveScopedModelSelection,
} from "../services/configurationClient";
import {
  type ArchitectPlanActivationPayload,
  type ArchitectPlanRecord,
  bindArchitectPlanConversation,
  getArchitectPlan,
  getArchitectPlanActivationPayload,
  getArchitectPlanChatTranscript,
  getArchitectPlanVisibleProjectIds,
  hasPersistedArchitectStrategy,
  isArchitectPlanReplicaDivergenceError,
  isArchitectPlanStrategyMutationLocked,
  listArchitectPlans,
  resolvePlanProjectContextId,
  resolveTargetBranch,
  syncArchitectPlanChatFromConversation,
  updateArchitectPlan,
} from "../services/architectPlanService";
import {
  getArchitectPlanLifecyclePhase,
  getArchitectPlanConversationTitle,
  isDefaultNewPlanFamilyLabel,
  isCanonicalArchitectPlan,
} from "../services/architectPlanPresentation";

import { selectInjectableMCPToolIds, selectCopilotToolIds } from "../services/mcp";
import { isMCPToolId } from "../services/mcpToolNames";
import { notify } from "../components/ui/toastService";
import {
  callScopedMcpTool,
  resolveScopedMcpRuntime,
} from "../services/scopedMcpRuntime";
import {
  getArchitectProfileAdjustedToolIds,
} from "../services/architectToolSurface";
import {
  canPlanFinalizationTaskReceiveMessages,
  isPlanFinalizationTaskSource,
} from "../services/planFinalization";
import {
  applyTaskTodoOperations,
  formatTaskTodoResult,
  resolveTaskTodoTarget,
} from "../services/taskTodoToolService";
import {
  buildTaskArtifactContextBlock,
  formatTaskArtifactGetResult,
  formatTaskArtifactListResult,
  formatTaskArtifactPutResult,
  putTaskArtifact,
  resolveTaskArtifactTarget,
} from "../services/architectPlanArtifactService";
import { DEFAULT_TOOL_RISK_LEVEL, filterDeniedToolIdsForRiskLevel } from "../services/toolSecurityPolicy";
import { previewGrantForTask } from "../services/operatePreviewAccess";
import {
  createAssistantPlaceholderMessage,
  createUserMessage,
  deleteConversation as deletePersistedConversation,
  deleteConversationTurn as deletePersistedConversationTurn,
  deleteConversations as deletePersistedConversations,
  deleteMessagesAfter as deletePersistedMessagesAfter,
  loadChatBootstrapSnapshot,
  loadConversationMessages,
  persistAssistantCompletionResult,
  persistAssistantPartialResult,
  renameConversation as renamePersistedConversation,
  updateEditedUserMessage,
  updateProviderInputItemsForMessage,
  type ChatPersistenceAdapters,
} from "../services/chatPersistenceService";
import { classifyToolTraceRecovery } from "../services/toolTraceState";
import {
  renderStandaloneTaskBranchName,
} from "../services/architectGitNaming";
import {
  getLocalProjectContextState,
} from "../services/localProjectContext";
import {
  getFocusedProjectForGroup,
  getGlobalProjectById,
  getProjectGroupByProjectId,
  getScopedGitActionableProjectIds,
  getScopedProjectIds,
  isProjectGitActionable,
} from "../services/globalProjects";
import { resolveTaskReference, taskReferenceMatches } from "../services/durableIdentity";
import {
  resolveImplementTaskForContext,
  retargetImplementTaskForSelection,
} from "../services/implementTaskContextResolver";
export { resolveImplementTaskForContext } from "../services/implementTaskContextResolver";
import {
  isProjectWorkspaceMissing,
  resolveProjectWorkspaceState,
} from "../services/projectWorkspaceState";
import { syncMacroMetadataAfterStream as syncMacroMetadataAfterStreamService } from "../services/macroSyncService";
import {
  resolveProjectExecutionContext,
  completePreparedTaskExecutionContext,
  type ProjectExecutionContext,
} from "../services/projectExecutionContext";
import {
  loadRepositoryInstructionContext,
  resolveRepositoryInstructionProjects,
} from "../services/repositoryInstructions";
import {
  getPlanExecutionModesByProjectId,
  resolvePlanProjectExecutionMode,
} from "../services/planExecutionModes";
import { buildQuestionnaireResponseArtifacts, buildQuestionnaireResponseProviderInputItems, findFirstUnansweredQuestionStepIndex, resolveActiveConversationQuestionnaire } from "../services/chatQuestionnaires";
import { buildCompactedMessagesForRequest, COMPACTED_CONVERSATION_STATE_MARKER, estimateConversationFootprint, isBlockableContextOverUsableBudget, type ContextBudgetPolicy, type ManualCompactionSkipReason, type MaybeCompactConversationResult, type SummaryGenerationInput } from "../services/contextCompaction";
import {
  buildAppliedCompactionAuditDetails,
  buildCompactionDecisionAuditMetadata,
  getCompactionBoundaryForMode,
  runContextCompactionOrchestration,
} from "../services/contextCompactionOrchestrator";

import {
  buildCompactionActivityStatus,
  getCompactionEventTrigger,
  isTransientCompactionStatus,
  resolveCompactionStatusFromState,
  type ConversationCompactionStatus,
  type SessionCompactionEvent,
} from "../services/contextCompactionSession";
import { createChatCompactionRuntime } from "../services/chatCompactionRuntime";
import {
  buildConversationReplayPlan,
  type ConversationReplayPlan,
} from "../services/conversationReplayService";
import {
  contextLimitsToFootprintFields,
  resolveModelContextLimits,
  type ContextLimitFootprintFields,
} from "../services/modelContextLimits";
import {
  appendAgentCodeCheckpoint,
  buildAgentCodeReplayRollbackPreview,
  buildAgentCodeReplayPreview,
  clearAgentCodeCheckpoints,
  createAgentCodeCheckpoint,
  hydrateAgentCodeReplayPreviewCurrentState,
  getAgentCodeReplayRecoveryKey,
  loadAgentCodeCheckpointHistory,
  loadAgentCodeCheckpoints,
  pruneAgentCodeCheckpointsToMessageIds,
  recoverAgentCodeReplayPreview,
  restoreAgentCodeReplayPreview,
  saveAgentCodeCheckpoints,
  serializeAgentCodeCheckpointHistory,
} from "../services/agentCodeCheckpoints";
import {
  LinkedConversationDeletionSagaCorruptionError,
  getLinkedDeletionSagaGeneration,
  loadLinkedConversationDeletionSagas,
  removeLinkedConversationDeletionSaga,
  startLinkedConversationDeletionSaga,
  upsertLinkedConversationDeletionSaga,
  type LinkedConversationDeletionSaga,
} from "../services/linkedTaskDeletionSaga";
import { applyEditingStrategyToToolIds } from "../services/aiEditingStrategy";
import {
  filterToolIdsForInternalAgentProfile,
  getInternalAgentProfilePromptPreferenceKey,
  resolveInternalAgentProfile,
  type InternalAgentProfile,
} from "../services/internalAgentProfile";
import {
  MACRO_TOOL_REGISTRY,
  type MacroToolRegistryEntry,
} from "../shared/macroToolRegistry";
import {
  EMPTY_CONTEXT_DIAGNOSTICS_COUNTS,
  buildContextDiagnosticsFromFootprint,
  type ConversationContextDiagnostics,
  type ConversationContextDiagnosticsProviderContext,
  type ConversationContextDiagnosticsRefreshMode,
  type ManualCompactionCompletedResult,
  type ManualCompactionResult,
  type ManualCompactionSkippedResult,
  type RepositoryInstructionDiagnosticSource,
} from "./chat/chatContextDiagnostics";
import {
  buildAssistantMessagePresentation,
  buildUserMessagePresentation,
  mapDbConversationToConversation,
  mapDbMessageToChatMessage,
} from "./chat/chatDbMappers";
import {
  EMPTY_AI_CONTEXT_SELECTIONS,
  buildAISelectionRestorePlan,
  cloneAIContextSelections,
  normalizeAIContextSelections,
  pruneAIContextSelections,
  removeConversationSelectionData as removeConversationSelectionDataFromState,
  upsertSelectionForContext,
  type PersistedAIContextSelections,
  type PersistedAISelection,
} from "./chat/chatAISelectionState";
import {
  buildMessageState,
  findChatMessageInState,
  getConversationMessagesFromState,
  indexMessagesByConversation,
  sortMessagesChronologically,
} from "./chat/chatMessageState";
import {
  EMPTY_MESSAGE_IMAGES,
  clearQuestionnaireDraftsForConversations,
  loadComposerDraftsFromStorage,
  loadMessageImagesFromStorage,
  loadQuestionnaireDraftsFromStorage,
  loadUnsavedAssistantResponsesFromStorage,
  removeUnsavedAssistantResponseFromStorage,
  readUnsavedAssistantResponsesFromStorage,
  saveComposerDraftsToStorage,
  readComposerDraftsFromStorage,
  activateComposerDraftWriter,
  retireComposerDraftWriter,
  drainComposerDraftWrites,
  saveMessageImagesToStorage,
  saveQuestionnaireDraftsToStorage,
  activateQuestionnaireDraftWriter,
  retireQuestionnaireDraftWriter,
  drainQuestionnaireDraftWrites,
  readQuestionnaireDraftsFromStorage,
  saveUnsavedAssistantResponseToStorage,
  setActiveQuestionnaireDraftStep,
  setQuestionnaireDraftForConversation,
  type MessageImageAttachment,
  type PersistedComposerDraft,
} from "./chat/chatLocalSessionState";
import { captureQueuedSubmission, type QueuedSubmission } from "./chat/chatQueuedSubmissions";
import type { QueuedSubmissionPreview, QueuedSubmissionRuntime } from "./chat/chatQueuedSubmissionRuntime";
import {
  buildConversationRuntimePatch,
  buildLegacyStreamingFlags,
  createConversationSessionId,
  createConversationTurnId,
  getConversationRuntimeSnapshot,
  getMessageTurnId,
  isConversationRuntimeActive,
  type ChatSendState,
} from "./chat/chatRuntimeState";
import { buildReplayTrimStatePatch } from "./chat/chatReplayTrimState";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export type {
  ConversationContextDiagnostics,
  ConversationContextDiagnosticsBreakdownItem,
  ConversationContextDiagnosticsProviderContext,
  ConversationContextDiagnosticsRefreshMode,
  ConversationContextDiagnosticsSource,
  ConversationContextDiagnosticsStatus,
  ManualCompactionCompletedResult,
  ManualCompactionResult,
  ManualCompactionSkippedResult,
  ManualCompactionSkipReason,
} from "./chat/chatContextDiagnostics";
export type { MessageImageAttachment } from "./chat/chatLocalSessionState";

const MANUAL_FEATURE_METADATA_ATTEMPT_LIMIT = 4;
const MANUAL_FEATURE_METADATA_TIMEOUT_MS = 15_000;
const ARCHITECT_PLAN_METADATA_ATTEMPT_LIMIT = 3;
const COPILOT_COMPACTION_SUMMARY_TIMEOUT_MS = 60_000;
const metadataGenerationInFlight = new Set<string>();
const conversationCompactionStateCache = new Map<
  string,
  ConversationCompactionState | null
>();
const conversationCompactionInProgress = new Set<string>();
const gitStageCommitChallengesByAssistantTurn = new Set<string>();
const LOCKED_AGENT_TOOL_IDS = [
  "config_list",
  "config_get",
  "config_validate",
  "config_patch",
  "skill_activate",
  "skill_read_resource",
  "skill_run_script",
] as const;
const assistantTurnContextByMessageId = new Map<
  string,
  { conversationId: string; mode: AppMode; agentType: AgentType | null }
>();

const estimateSerializedPayloadTokensForProvider = (params: {
  messages: StreamMessage[];
  providerType?: string | null;
  providerId?: string | null;
  baseUrl?: string | null;
  modelId: string;
}): number => {
  if (params.providerType === "copilot") {
    return estimateCopilotSerializedPayloadTokens({
      messages: normalizeMessagesForProviderContext("copilot", params.messages),
      providerType: params.providerType ?? undefined,
      providerId: params.providerId ?? undefined,
      baseUrl: params.baseUrl ?? undefined,
      modelId: params.modelId,
    });
  }

  return estimateChatCompletionSerializedPayloadTokens({
    messages: params.messages,
    providerType: params.providerType ?? undefined,
    providerId: params.providerId ?? undefined,
    baseUrl: params.baseUrl ?? undefined,
    modelId: params.modelId,
  });
};
const agentCodeCheckpointLoadPromisesByConversationId = new Map<
  string,
  Promise<AgentCodeCheckpoint[]>
>();
const chatPersistenceAdapters: ChatPersistenceAdapters = {
  isTauriAvailable: () => tauriIpc.isTauriAvailable(),
  get ipc() {
    return tauriIpc;
  },
  now: () => new Date(),
  randomIdSuffix: () => Math.random().toString(36).slice(2, 8),
};
const LIVE_CONTEXT_DIAGNOSTICS_THROTTLE_MS = 1000;
const buildStandaloneImplementSystemInstruction = (task: ImplementTask): string => {
  const appState = useAppStore.getState();
  const resolutions = (task.execution_targets ?? []).map((target) =>
    resolveProjectExecutionMode({
      project: appState.getProjectById(target.projectId),
      target,
    }).mode
  );
  const hasGitTarget = resolutions.includes('git');
  const hasDirectTarget = resolutions.includes('direct');
  const executionInstruction = hasDirectTarget && hasGitTarget
    ? 'This task mixes Git and direct targets. Use Git tools only for Git targets. Edit direct targets in their project directory without branch, worktree, commit, merge, or other Git operations.'
    : hasDirectTarget
      ? 'This is a direct-edit task. Work in the project directory without branch, worktree, commit, merge, or other Git operations.'
      : 'In Build mode, use workspace and Git tools against the selected task repository or worktree.';
  return `This is a standalone implementation task, not an Architect plan task. Do not call task_todo_* or task_artifact_* tools; they are unavailable for standalone tasks. Work directly from the conversation, task title, and execution context. ${executionInstruction} The agent terminal remains independent from that workspace. In Plan mode, inspect only and return a concrete plan.`;
};
const ARCHITECT_TASK_ONLY_TOOL_IDS = new Set([
  "task_todo_get",
  "task_todo_update",
  "task_artifact_list",
  "task_artifact_get",
  "task_artifact_put",
]);
const COMPACTION_SUMMARY_SYSTEM_PROMPT =
  "Compact older conversation history for a programming agent into schema v3. Return ONLY valid JSON with keys " +
  '"currentObjective", "userInstructions", "decisions", "discoveries", "openQuestions", "activeFiles", "toolFacts", "knownErrors", "remainingWork", "summary". ' +
  'Use short factual strings. "userInstructions", "decisions", "discoveries", "openQuestions", "activeFiles", "toolFacts", "knownErrors", and "remainingWork" must be arrays of strings. ' +
  "Preserve acceptance criteria, user preferences, exact file paths, commands run, errors, decisions, and remaining work. Do not invent facts.";

interface CompactionSummaryAttemptOptions {
  compactableMessageLimit: number;
  compactableCharsPerMessage: number;
  retainedMessageLimit: number;
  sourceLimit: number;
  toolDigestLimit: number;
}

const getCompactionSummaryAttemptPlan = (
  compactableMessageCount: number,
): CompactionSummaryAttemptOptions[] => [
  {
    compactableMessageLimit: compactableMessageCount,
    compactableCharsPerMessage: 2400,
    retainedMessageLimit: 6,
    sourceLimit: 12,
    toolDigestLimit: 18,
  },
  {
    compactableMessageLimit: Math.min(compactableMessageCount, 24),
    compactableCharsPerMessage: 1200,
    retainedMessageLimit: 5,
    sourceLimit: 8,
    toolDigestLimit: 12,
  },
  {
    compactableMessageLimit: Math.min(compactableMessageCount, 12),
    compactableCharsPerMessage: 600,
    retainedMessageLimit: 4,
    sourceLimit: 4,
    toolDigestLimit: 8,
  },
];

const clearGitStageCommitChallengesForConversations = (
  conversationIds: string[],
) => {
  if (conversationIds.length === 0) {
    return;
  }
  const prefixes = conversationIds.map((conversationId) => `${conversationId}::`);
  Array.from(gitStageCommitChallengesByAssistantTurn).forEach((key) => {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      gitStageCommitChallengesByAssistantTurn.delete(key);
    }
  });
};

const clearAssistantTurnContextsForConversations = (
  conversationIds: string[],
) => {
  if (conversationIds.length === 0) {
    return;
  }
  const removedConversationIds = new Set(conversationIds);
  Array.from(assistantTurnContextByMessageId.entries()).forEach(
    ([messageId, context]) => {
      if (removedConversationIds.has(context.conversationId)) {
        assistantTurnContextByMessageId.delete(messageId);
      }
    },
  );
};

interface LiveContextDiagnosticsRefreshState {
  timeoutId: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  pending: boolean;
  lastStartedAt: number;
}

interface LiveStreamDiagnosticsPayload {
  systemMessage: string;
  preparedMessages: StreamMessage[];
  orderedMessages: ChatMessage[];
  citations: Citation[];
  baseline: StreamContextDiagnosticsBaseline;
}

const isProviderContextOverflowError = (error: unknown): boolean => {
  return isContextOverflowErrorLike(error);
};


const normalizeComparableBranchName = (value: string): string =>
  value
    .trim()
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\//, "");

const branchNameMatchesCandidate = (
  existingBranchName: string,
  candidateBranchName: string,
): boolean => {
  const normalizedExisting = normalizeComparableBranchName(existingBranchName);
  return (
    normalizedExisting === candidateBranchName ||
    normalizedExisting.endsWith(`/${candidateBranchName}`)
  );
};

type ChatHydrationStatus = "idle" | "hydrating" | "ready" | "error";
type ChatRestoreStatus = "idle" | "resolving" | "ready" | "error";
type ChatContextKey = string;
const PENDING_ARCHITECT_CONVERSATION_PREFIX = "pending-architect-";
const pendingArchitectConversationId = (targetBranch: string, planId: string) =>
  `${PENDING_ARCHITECT_CONVERSATION_PREFIX}${targetBranch}-${planId}`;

interface ChatSendResult {
  status: "sent";
  conversationId: string;
  turnId: string;
  userMessageId: string;
  assistantMessageId: string | null;
}

interface ChatSendCancelledResult {
  status: "cancelled";
  conversationId: string;
  turnId: string;
  userMessageId: null;
  assistantMessageId: null;
}


const scopedModelPreferenceKeys = (
  mode: AppMode,
  agentType: AgentType | null | undefined,
  internalAgentProfile: InternalAgentProfile | null | undefined,
): string[] => {
  if (internalAgentProfile === "plan_explorer") {
    return ["planExplorer", "plan_explorer", "architect"];
  }
  if (internalAgentProfile === "task_reviewer") {
    return ["taskReviewer", "task_reviewer", "implement"];
  }
  if (internalAgentProfile === "repo_auditor") {
    return ["repoAuditor", "repo_auditor", "implement"];
  }
  if (mode === "Architect") return ["architect"];
  if (mode === "Implement") {
    return agentType === "plan"
      ? ["implementPlan", "implement"]
      : ["implementBuild", "implement"];
  }
  return ["chat"];
};

interface ArchitectTranscriptState {
  dbCount: number;
  metadataCount: number;
  relation: "equal" | "db_prefix" | "metadata_prefix" | "diverged";
}

type ArchitectPlanNamingRecoveryStage = "choice" | "manual";

interface ArchitectPlanNamingRecoveryState {
  conversationId: string;
  planId: string;
  targetBranch: string;
  firstUserContent: string;
  providerId: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort | null;
  stage: ArchitectPlanNamingRecoveryStage;
  isSubmitting: boolean;
  error: string | null;
}

type ConversationMessageLoadStatus = "idle" | "loading" | "ready" | "error";

export type {
  ConversationCompactionPhase,
  ConversationCompactionStatus,
  SessionCompactionEvent,
  SessionCompactionEventStatus,
} from "../services/contextCompactionSession";

export interface LiveStreamContextEstimate {
  sessionId: string;
  assistantMessageId: string;
  version: number;
  baseline?: StreamContextDiagnosticsBaseline;
  visibleContent: string;
  visibleContentLength: number;
  hiddenContext?: string;
  providerInputItems?: unknown[];
  providerTurnState?: ProviderTurnState;
  toolTraces: ToolTrace[];
  updatedAt: string;
}

export type ActiveTurnSubmissionBehavior = "steer" | "queue";

export interface ComposerSubmissionPayload {
  conversationId: string;
  content: string;
  hiddenContext?: string;
  taskId?: string | null;
  images?: MessageImageAttachment[];
  internalAgentProfile?: InternalAgentProfile | null;
  contextRefs?: ChatMessage["context_refs"];
  composerContextRefs?: ContextReference[];
}

interface ChatStore {
  messages: ChatMessage[];
  messagesByConversationId: Record<string, ChatMessage[]>;
  messageIndexById: Record<string, number>;
  messageLoadStatusByConversationId: Record<
    string,
    ConversationMessageLoadStatus | undefined
  >;
  conversations: Conversation[];
  selectedConversationId: string | null;
  selectedConversationIdsByMode: Partial<Record<AppMode, string | null>>;
  hydrationStatus: ChatHydrationStatus;
  restoreStatus: ChatRestoreStatus;
  activeContextKey: ChatContextKey | null;
  selectedConversationContextKey: ChatContextKey | null;
  selectionRequestId: number;
  pendingArchitectPlanSwitchRequestId: number | null;
  conversationRuntimeById: Record<string, ConversationRuntimeState | undefined>;
  standaloneTaskLaunchByConversationId: Record<
    string,
    StandaloneTaskLaunchProgress | undefined
  >;
  conversationCompactionStatusById: Record<
    string,
    ConversationCompactionStatus | undefined
  >;
  sessionCompactionEventsByConversationId: Record<
    string,
    SessionCompactionEvent[] | undefined
  >;
  agentCodeCheckpointsByConversationId: Record<
    string,
    AgentCodeCheckpoint[] | undefined
  >;
  contextDiagnosticsByConversationId: Record<
    string,
    ConversationContextDiagnostics | undefined
  >;
  liveStreamContextEstimatesByConversationId: Record<
    string,
    LiveStreamContextEstimate | undefined
  >;
  isLoading: boolean;
  isStreaming: boolean;
  sendState: ChatSendState;
  lastError: string | null;
  abortController: AbortController | null;
  messageImagesByMessageId: Record<string, MessageImageAttachment[]>;
  questionnaireDraftsByConversationId: Record<
    string,
    ConversationQuestionnaireDraft
  >;
  pendingToolApprovalByConversationId: Record<string, PendingToolApproval | undefined>;
  toolApprovalRecoveryError: string | null;
  dismissToolApprovalRecoveryError: () => void;
  conversationApprovalGrantsByConversationId: Record<
    string,
    ConversationApprovalGrant[]
  >;
  skillTurnFeedbackByMessageId: Record<string, SkillTurnFeedback | undefined>;
  architectPlanNamingRecovery: ArchitectPlanNamingRecoveryState | null;
  pendingComposerDraftByConversationId: Record<string, string>;
  composerDraftsByContextKey: Record<string, ComposerDraft>;
  /** A first Architect draft keeps its pending key until the plan references the
   * created conversation; the pending key then forwards to that conversation. */
  composerDraftConversationAliases: Record<string, string>;
  addMessage: (message: ChatMessage) => void;
  clearLastError: () => void;
  updateMessageContent: (messageId: string, content: string) => void;
  updateMessageFields: (
    messageId: string,
    patch: Partial<
      Pick<
        ChatMessage,
        | "tool_traces"
        | "turn_id"
        | "hidden_context"
        | "provider_input_items"
        | "provider_turn_state"
        | "context_refs"
        | "completion_reason"
        | "generation_attempts"
        | "persistence_state"
        | "persistence_error"
      >
    >,
  ) => void;
  updateLastMessage: (content: string) => void;
  appendToLastMessage: (token: string) => void;
  appendToMessage: (messageId: string, tokenChunk: string) => void;
  clearMessages: () => void;
  selectConversation: (conversationId: string) => Promise<boolean>;
  selectConversationAI: (conversationId: string, selection: {
    providerId: string; modelId: string; reasoningEffort: ReasoningEffort | null;
  }, options: { pilotActionToken: symbol; beforeEffect: () => Promise<void> }) => Promise<void>;
  clearSelectedConversation: () => void;
  createConversation: (
    title: string,
    taskId: string | null,
    projectId: string | null,
    groupId?: string | null,
    options?: { selectConversation?: boolean },
  ) => Promise<Conversation>;
  ensurePilotTaskConversation: (taskId: string, pilotActionToken: symbol) => Promise<Conversation>;
  /** Copies a restored, read-only conversation into a new Chat and opens it. */
  copyRestoredConversation: (conversationId: string) => Promise<Conversation>;
  beginArchitectPlanSwitch: (params?: { requestId?: number }) => void;
  invalidateConversationResolution: () => void;
  captureArchitectPlanRecovery: (planId: string, targetBranch: string) => (isCurrentActivation: () => boolean) => Promise<void>;
  ensureArchitectConversationForPlan: (params: {
    plan: ArchitectPlanRecord;
    targetBranch: string;
    fallbackProjectId?: string;
    fallbackGroupId?: string;
    sharedConversation?: boolean;
    conversationIdHint?: string | null;
    chatMessagesHint?: ArchitectPlanActivationPayload["chatMessages"];
    chatMessagesLoaded?: boolean;
    chatTranscriptRevision?: string | null;
    chatMessageCount?: number;
    replicaScopeKey?: string | null;
    replicaProjectId?: string | null;
  }) => Promise<{
    conversationId: string | null;
    restoredTranscript: boolean;
    createdConversation: boolean;
    deferredUntilTurnCompletion?: boolean;
  }>;
  materializeArchitectConversation: (conversationId: string) => Promise<string>;
  getPendingArchitectConversationTarget: (conversationId: string) => { planId: string; branchName: string } | null;
  /** The conversation whose composer draft this conversation shares while a first Architect send settles. */
  resolveComposerDraftConversationId: (conversationId: string) => string;
  /** An archived or deleted plan no longer offers the draft written before its first conversation. */
  discardArchitectPlanPendingDraft: (params: { targetBranch: string; planId: string }) => void;
  ensureConversationForCurrentMode: (
    lifecycle?: LifecycleContext,
    isOwnerCurrent?: () => boolean,
    onSuperseded?: () => void,
  ) => Promise<string | null>;
  reapplySelectionForCurrentContext: (lifecycle?: LifecycleContext) => Promise<void>;
  renameConversation: (conversationId: string, title: string) => Promise<void>;
  togglePinConversation: (conversationId: string) => Promise<boolean>;
  deleteConversation: (
    conversationId: string,
    confirmation?: {
      mode: "chat" | "implement" | "architect";
      typedProjectName?: string;
    },
  ) => Promise<void>;
  deleteChatConversations: (conversationIds: string[]) => Promise<void>;
  assertPilotConversationDeletionReady: (conversationId: string, token: symbol) => void;
  completeLinkedTaskConversationDeletion: (conversationId: string, options?: { pilotActionToken?: symbol; beforeEffect?: () => Promise<void> }) => Promise<boolean>;
  markAsRead: (conversationId: string) => void;
  refreshConversationMetadata: () => Promise<void>;
  hydrateConversationManagementArchives: () => Promise<void>;
  getConversationByTask: (taskId: string) => Conversation | undefined;
  getConversationMessages: (conversationId: string) => ChatMessage[];
  ensureMessagesLoaded: (conversationId: string) => Promise<void>;
  getConversationRuntime: (conversationId: string) => ConversationRuntimeState;
  compactConversationNow: (conversationId: string) => Promise<ManualCompactionResult>;
  refreshConversationContextDiagnostics: (
    conversationId: string,
    options?: {
      mode?: ConversationContextDiagnosticsRefreshMode;
      providerContext?: ConversationContextDiagnosticsProviderContext;
    },
  ) => Promise<void>;
  setComposerDraft: (conversationId: string, text: string) => void;
  peekComposerDraft: (conversationId: string) => string | null;
  consumeComposerDraft: (conversationId: string) => string | null;
  acknowledgeComposerDraft: (conversationId: string) => void;
  saveComposerDraftForContext: (contextKey: string, draft: ComposerDraft) => void;
  getComposerDraftForContext: (contextKey: string) => ComposerDraft | null;
  clearComposerDraftForContext: (contextKey: string) => void;
  discardComposerDraftForConversation: (conversationId: string) => void;
  migrateComposerDraftContext: (fromContextKey: string, toContextKey: string,
    prepareRecovery?: (draft: ComposerDraft) => ComposerDraft | null) => void;
  getPendingToolApproval: (conversationId: string) => PendingToolApproval | null;
  approvePendingToolApprovalOnce: (conversationId: string, pilotActionToken?: symbol) => void;
  approvePendingToolApprovalForConversation: (conversationId: string, pilotActionToken?: symbol) => void;
  denyPendingToolApproval: (conversationId: string, reason?: string, pilotActionToken?: symbol) => void;
  resolvePendingToolApprovalForPilot: (params: {
    conversationId: string;
    assistantMessageId: string;
    toolCallId: string;
    resolution: PendingToolApprovalResolution;
    pilotActionToken: symbol;
    beforeEffect?: () => Promise<void>;
  }) => Promise<PendingToolApprovalResolution>;
  getActiveQuestionnaire: (
    conversationId: string,
  ) => ConversationQuestionnaireState | null;
  startQuestionnaireResponseEdit: (messageId: string) => boolean;
  cancelQuestionnaireSession: (conversationId: string) => void;
  setActiveQuestionnaireStep: (
    conversationId: string,
    stepIndex: number,
  ) => void;
  setActiveQuestionnaireDraftText: (
    conversationId: string,
    value: string,
  ) => void;
  recordActiveQuestionnaireAnswer: (
    conversationId: string,
    answer: string,
  ) => { completed: boolean; state: ConversationQuestionnaireState | null } | null;
  submitActiveQuestionnaire: (
    conversationId: string,
    options?: {
      taskId?: string | null;
      pilotActionToken?: symbol;
      beforeEffect?: () => Promise<void>;
    },
  ) => Promise<ChatSendResult | ChatSendCancelledResult | null>;
  sendMessage: (payload: {
    conversationId: string;
    content: string;
    taskId?: string | null;
    images?: MessageImageAttachment[];
    internalAgentProfile?: InternalAgentProfile | null;
    hiddenContext?: string;
    providerInputItems?: unknown[];
    contextRefs?: ChatMessage["context_refs"];
    onUserMessagePublished?: (messageId: string) => void;
    pilotTarget?: ({ mode: "Chat"; taskId?: never } | { mode?: never; taskId: string }) & {
      actionToken: symbol;
      beforeEffect?: () => Promise<void>;
      expectedModel?: { providerId: string; modelId: string; reasoningEffort: ReasoningEffort | null };
      beforeAssistantPrepare?: () => Promise<void>;
      beforeAssistantStart?: (assistant: ChatMessage) => Promise<void>;
      onAssistantStarted?: (assistant: ChatMessage) => Promise<void>;
    };
    submissionTurnId?: string;
    questionIntent?: tauriIpc.ChatIntentReceipt;
    persistedUserMessage?: ChatMessage;
  }, queuedSubmission?: QueuedSubmission, continuation?: QueuedSubmission) => Promise<ChatSendResult | ChatSendCancelledResult>;
  sendGoalContinuation: (conversationId: string, content: string) => Promise<ChatSendResult | ChatSendCancelledResult>;
  submitDuringActiveTurn: (
    payload: ComposerSubmissionPayload,
    behavior: ActiveTurnSubmissionBehavior,
  ) => Promise<"steered" | "queued">;
  stopConversationStream: (conversationId: string, pilotActionToken?: symbol) => void;
  retryQueuedSubmissions: (conversationId: string) => Promise<void>;
  editQueuedSubmission: (id: string, content: string) => Promise<void>;
  removeQueuedSubmission: (id: string) => Promise<void>;
  queuedSubmissionPreviews: QueuedSubmissionPreview[];
  pendingQueuedSubmissions: Array<{ id: string; conversationId: string }>;
  attemptedQueuedSubmissions: Array<{ id: string; conversationId: string }>;
  queuedSubmissionRecoveryByConversationId: Record<string, { count: number; error?: string }>;
  clearConversationRuntimeError: (conversationId: string) => void;
  retryAssistantPersistence: (messageId: string) => Promise<void>;
  deleteUnsavedAssistantResponse: (messageId: string) => Promise<void>;
  stopStreaming: () => void;
  getAgentCodeReplayPreview: (
    messageId: string,
  ) => Promise<AgentCodeReplayPreview | null>;
  restoreAgentCodeForReplay: (
    preview: AgentCodeReplayPreview,
  ) => Promise<void>;
  rollbackPendingAgentCodeReplay: (conversationId: string) => Promise<void>;
  editMessage: (
    messageId: string,
    newContent: string,
    options?: {
      hiddenContext?: string;
      contextRefs?: ChatMessage["context_refs"];
      providerInputItems?: unknown[];
      replaceStructuredFields?: boolean;
      clearQuestionnaireSession?: boolean;
      skipAgentCodeReplayCheck?: boolean;
    },
  ) => Promise<void>;
  setMessageImages: (
    messageId: string,
    images: MessageImageAttachment[],
  ) => void;
  getMessageImages: (messageId: string) => MessageImageAttachment[];
  dismissArchitectPlanNamingRecovery: () => void;
  setArchitectPlanNamingRecoveryStage: (
    stage: ArchitectPlanNamingRecoveryStage,
  ) => void;
  retryArchitectPlanNamingRecovery: () => Promise<boolean>;
  submitArchitectPlanManualName: (value: string) => Promise<boolean>;
  syncArchitectPlanConversationMetadata: (
    conversationId: string,
    plan: ArchitectPlanRecord,
    descriptionOverride?: string,
  ) => Promise<void>;
  composerContextRefs: ContextReference[];
  replaceComposerContextRefs: (
    refs: ContextReference[],
    conversationId?: string | null,
  ) => void;
  addComposerContextRef: (ref: ContextReference) => void;
  removeComposerContextRef: (id: string, kind: ContextRefKind) => void;
  clearComposerContextRefs: () => void;
  reconcileProjectRegistry: (
    validGroupIds: string[],
    validProjectIds: string[],
  ) => void;
  startSubscriptions: (lifecycle?: LifecycleContext) => () => void;
  stopSubscriptions: () => void;
  drainSubscriptions: () => Promise<void>;
  initialize: (lifecycle?: LifecycleContext) => Promise<void>;
  reconcileConversationAdmission: (conversationId: string) => Promise<{ runtime: string; handle: string }>;
  withArchiveReadersPaused: <T>(operation: () => Promise<T>) => Promise<T>;
  initializeCritical: (lifecycle?: LifecycleContext) => Promise<void>;
  resumeAfterInitialize: (lifecycle?: LifecycleContext) => Promise<void>;
}

interface TranscriptComparableMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

interface ResolvedConversationForContext {
  conversationId: string | null;
  source: "active_plan" | "mode_fallback";
  deferredUntilTurnCompletion?: boolean;
  planId?: string;
  targetBranch?: string;
  fallbackProjectId?: string | null;
  fallbackGroupId?: string | null;
}

export type ComposerDraft = import("../services/chat/composerSubmission").ComposerSnapshot;

const buildChatContextKey = (
  appState: Pick<
    ReturnType<typeof useAppStore.getState>,
    | "mode"
    | "selectedGroupId"
    | "selectedProjectId"
    | "selectedTaskId"
    | "activeArchitectPlanId"
    | "activePlanContext"
  >,
): ChatContextKey => {
  if (appState.mode === "Architect") {
    if (!demoWorkflowJourney) {
      const { draft } = useArchitectLibraryStore.getState();
      // The composer key follows the system across document versions.
      return JSON.stringify(["Architect", draft?.id ?? null, null]);
    }
    if (appState.activeArchitectPlanId) {
      return [
        "Architect",
        "plan",
        appState.activeArchitectPlanId,
        appState.activePlanContext?.targetBranch || "none",
        appState.selectedGroupId || "none",
        appState.selectedProjectId || "none",
      ].join("::");
    }

    return [
      "Architect",
      "scope",
      appState.selectedGroupId || "none",
      appState.selectedProjectId || "none",
      appState.activePlanContext?.targetBranch || "none",
    ].join("::");
  }

  return [
    appState.mode,
    appState.selectedGroupId || "none",
    appState.selectedProjectId || "none",
    appState.selectedTaskId || "none",
  ].join("::");
};

const isChatContextKeyCurrent = (contextKey: ChatContextKey): boolean =>
  buildChatContextKey(useAppStore.getState()) === contextKey;

const toComparableChatMessage = (
  message: ChatMessage,
): TranscriptComparableMessage => ({
  id: message.id,
  role: message.role,
  content: message.content,
  createdAt: message.timestamp,
});

const assistantPersistencePayloadMatches = (
  persisted: ChatMessage,
  recovered: ChatMessage,
): boolean => {
  const comparable = (message: ChatMessage) => buildMessageUpdateParams(message.id, message.content, {
    ...responseOptions(message),
    // SQLite's reader omits empty tool traces. All other fields follow the
    // real wire builder, including its null/absence normalization.
    toolTraces: message.tool_traces ?? [],
  });
  try {
    return JSON.stringify(comparable(persisted)) === JSON.stringify(comparable(recovered));
  } catch {
    // Two unserializable values cannot establish persisted-copy equivalence.
    return false;
  }
};

const mergeRecoveredAssistantResponses = (
  persistedMessages: ChatMessage[],
  recoveredMessages: ChatMessage[],
): { messages: ChatMessage[]; reconciledMessageIds: string[] } => {
  if (recoveredMessages.length === 0) {
    return { messages: persistedMessages, reconciledMessageIds: [] };
  }

  const recoveredById = new Map(
    recoveredMessages.map((message) => [message.id, message]),
  );
  const reconciledMessageIds: string[] = [];
  const merged = persistedMessages.map((message) => {
    const recovered = recoveredById.get(message.id);
    if (!recovered) return message;
    recoveredById.delete(message.id);
    if (assistantPersistencePayloadMatches(message, recovered)) {
      reconciledMessageIds.push(message.id);
      return message;
    }
    return recovered;
  });

  return {
    messages: sortMessagesChronologically([
      ...merged,
      ...recoveredById.values(),
    ]),
    reconciledMessageIds,
  };
};

const resolveConversationQuestionnaireFromState = (
  state: Pick<
    ChatStore,
    | "messages"
    | "messagesByConversationId"
    | "questionnaireDraftsByConversationId"
  >,
  conversationId: string,
): ConversationQuestionnaireState | null =>
  resolveActiveConversationQuestionnaire(
    conversationId,
    getConversationMessagesFromState(state, conversationId),
    state.questionnaireDraftsByConversationId[conversationId],
  );

const getStrictTranscriptFingerprint = (
  message: TranscriptComparableMessage,
): string => {
  const trimmedId = message.id.trim();
  if (trimmedId.length > 0) {
    return `id:${trimmedId}:${message.role}:${message.content}:${message.createdAt}`;
  }
  return `f:${message.role}:${message.content}:${message.createdAt}`;
};

const getSemanticTranscriptFingerprint = (
  message: TranscriptComparableMessage,
): string => `s:${message.role}:${message.content}`;

const normalizeGuidedToolRequestText = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’`]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const userExplicitlyRequestsQuestionTool = (value: string): boolean => {
  const normalized = normalizeGuidedToolRequestText(value);
  if (!normalized) return false;

  const explicitPhrases = [
    "outil question",
    "question tool",
    "tool question",
    "use the question tool",
    "use question tool",
    "utilise l outil question",
    "utiliser l outil question",
    "utilise outil question",
    "utiliser outil question",
  ];

  return explicitPhrases.some((phrase) => normalized.includes(phrase));
};

const compareTranscriptSequence = (
  dbMessages: TranscriptComparableMessage[],
  metadataMessages: TranscriptComparableMessage[],
  fingerprintFor: (message: TranscriptComparableMessage) => string,
): ArchitectTranscriptState => {
  const sharedLength = Math.min(dbMessages.length, metadataMessages.length);

  for (let index = 0; index < sharedLength; index += 1) {
    if (
      fingerprintFor(dbMessages[index]!) !==
      fingerprintFor(metadataMessages[index]!)
    ) {
      return {
        dbCount: dbMessages.length,
        metadataCount: metadataMessages.length,
        relation: "diverged",
      };
    }
  }

  if (dbMessages.length === metadataMessages.length) {
    return {
      dbCount: dbMessages.length,
      metadataCount: metadataMessages.length,
      relation: "equal",
    };
  }

  return {
    dbCount: dbMessages.length,
    metadataCount: metadataMessages.length,
    relation:
      dbMessages.length < metadataMessages.length
        ? "db_prefix"
        : "metadata_prefix",
  };
};

const compareArchitectTranscriptState = (
  dbMessages: TranscriptComparableMessage[],
  metadataMessages: TranscriptComparableMessage[],
): ArchitectTranscriptState => {
  const strictState = compareTranscriptSequence(
    dbMessages,
    metadataMessages,
    getStrictTranscriptFingerprint,
  );
  if (strictState.relation !== "diverged") {
    return strictState;
  }

  return compareTranscriptSequence(
    dbMessages,
    metadataMessages,
    getSemanticTranscriptFingerprint,
  );
};

export const useChatStore = create<ChatStore>((set, get) => {
  let aiSelections = { ...EMPTY_AI_CONTEXT_SELECTIONS };
  let aiSelectionsLoaded = false;
  let composerContextRefsRevision = 0;
  let subscriptionScope: ReturnType<typeof createLifecycleScope> | null = null;
  let subscriptionRetirement: Promise<void> = Promise.resolve();
  const subscriptionCleanupFailures: unknown[] = [];
  const selectionPersistence = createLifecycleScope();
  let archiveUnsubscribe: (() => void) | null = null;
  let providerSelectionUnsubscribe: (() => void) | null = null;
  let contextSelectionUnsubscribe: (() => void) | null = null;
  let taskAwaitingResponseSyncUnsubscribe: (() => void) | null = null;
  let hydrationPromise: Promise<void> | null = null;
  let conversationResolutionGeneration = 0;
  const architectConversationRecoveryContexts = new Set<ChatContextKey>();
  const architectTurns = new Map<string, {
    planId: string;
    targetBranch: string;
    contextKey: ChatContextKey;
    sessionId: string;
    turnId: string;
    assistantMessageId: string;
    userMessageId: string;
    syncInFlight: boolean;
  }>();
  const nativeImageMessageIds = new Set<string>();
  const nativeImageCacheEntries = new Map<string, { bytes: number; count: number; images: MessageImageAttachment[] }>();
  const hydratedImageMessageIds = new Set<string>();
  const nativeImageLoadPromises = new Map<string, Promise<void>>();
  let nativeImageScope = createLifecycleScope();
  const nativeImageCacheBytes = 64 * 1024 * 1024;
  const nativeImageCacheCount = 512;
  // Native IPC bounds one message to 8 MiB raw and at most ten images. Reserve
  // base64 expansion, per-image headers/padding and UTF-16 before invoking it.
  const nativeImageReadBytes = 2 * (4 * Math.ceil(8 * 1024 * 1024 / 3) + 10 * 512);
  const nativeImageReadCount = 10;
  const restoredImageReadBytes = 2 * 22 * 1024 * 1024;
  const restoredImageReadCount = 128;
  let nativeImageReservedBytes = 0;
  let nativeImageReservedCount = 0;
  let nativeImageLoadGeneration = 0;
  // Native bytes remain durable without consuming the ordinary image-cache budget.
  const persistMessageImageCache = (images: Record<string, MessageImageAttachment[]>) =>
    saveMessageImagesToStorage(Object.fromEntries(Object.entries(images)
      .filter(([id, value]) => nativeImageCacheEntries.get(id)?.images !== value)));
  const evictNativeImages = (id: string) => {
    const entry = nativeImageCacheEntries.get(id);
    nativeImageCacheEntries.delete(id);
    nativeImageMessageIds.delete(id);
    hydratedImageMessageIds.delete(id);
    set(state => {
      if (state.messageImagesByMessageId[id] !== entry?.images) return state;
      const next = { ...state.messageImagesByMessageId };
      delete next[id];
      return { messageImagesByMessageId: next };
    });
    if (entry) releaseArchiveImages(entry.images);
  };
  const makeNativeImageRoom = (bytes: number, count: number, protectedIds: ReadonlySet<string>) => {
    for (const [id, entry] of nativeImageCacheEntries) {
      if (get().messageImagesByMessageId[id] !== entry.images) {
        nativeImageCacheEntries.delete(id);
        nativeImageMessageIds.delete(id);
        hydratedImageMessageIds.delete(id);
        releaseArchiveImages(entry.images);
      }
    }
    let total = Array.from(nativeImageCacheEntries.values()).reduce((sum, entry) =>
      ({ bytes: sum.bytes + entry.bytes, count: sum.count + entry.count }),
      { bytes: nativeImageReservedBytes + bytes, count: nativeImageReservedCount + count });
    if (bytes + nativeImageReservedBytes > nativeImageCacheBytes ||
        count + nativeImageReservedCount > nativeImageCacheCount) return false;
    const victims: string[] = [];
    for (const [id, entry] of nativeImageCacheEntries) {
      if (total.bytes <= nativeImageCacheBytes && total.count <= nativeImageCacheCount) break;
      if (protectedIds.has(id)) continue;
      victims.push(id);
      total = { bytes: total.bytes - entry.bytes, count: total.count - entry.count };
    }
    if (total.bytes > nativeImageCacheBytes || total.count > nativeImageCacheCount) return false;
    victims.forEach(evictNativeImages);
    return true;
  };
  const cacheNativeImages = (id: string, images: MessageImageAttachment[], allowLargerRead = false) => {
    const bytes = images.reduce((total, image) => total + 2 * image.dataUrl.length, 0);
    let previous = nativeImageCacheEntries.get(id);
    if (previous && get().messageImagesByMessageId[id] !== previous.images) {
      nativeImageCacheEntries.delete(id);
      nativeImageMessageIds.delete(id);
      hydratedImageMessageIds.delete(id);
      releaseArchiveImages(previous.images);
      previous = undefined;
    }
    // Check the complete result before replacing any existing entry.
    if ((!allowLargerRead && (images.length > nativeImageReadCount || bytes > nativeImageReadBytes)) ||
        (get().messageImagesByMessageId[id]?.length && !nativeImageMessageIds.has(id))) return false;
    if (!makeNativeImageRoom(Math.max(0, bytes - (previous?.bytes ?? 0)),
      Math.max(0, images.length - (previous?.count ?? 0)), new Set([id]))) return false;
    nativeImageMessageIds.add(id);
    nativeImageCacheEntries.delete(id);
    nativeImageCacheEntries.set(id, { bytes, count: images.length, images });
    hydratedImageMessageIds.add(id);
    set(state => ({ messageImagesByMessageId: { ...state.messageImagesByMessageId, [id]: images } }));
    if (previous && previous.images !== images) releaseArchiveImages(previous.images);
    return true;
  };
  const resetNativeImageHydration = (archiveOnly = false) => {
    const retired = nativeImageScope;
    retired.stop();
    nativeImageScope = createLifecycleScope();
    nativeImageLoadGeneration++;
    for (const [id, entry] of nativeImageCacheEntries) {
      if (!archiveOnly || entry.images.some(isArchiveImage)) evictNativeImages(id);
    }
    if (!archiveOnly) {
      nativeImageMessageIds.clear();
      hydratedImageMessageIds.clear();
    }
    nativeImageLoadPromises.clear();
    // Retired IPC reads keep their reservations until their results settle.
    return retired.drain();
  };
  const messageLoadPromisesByConversationId = new Map<string, Promise<void>>();
  const checkpointMutationQueuesByConversationId = new Map<string, Promise<void>>();
  const deletedConversationIds = new Set<string>();
  const enqueueConversationMetadataWrite = createKeyedSerialQueue<string>();
  const manuallyRenamedConversationIds = new Set<string>();
  const manualConversationTitleKey = (id: string) => `conversation-manual-title:${id}`;
  // A conversation can retain its creation language after the UI language changes.
  let defaultChatTitles: Promise<Set<string>> | undefined;
  const isDefaultChatTitle = async (title: string) => {
    defaultChatTitles ??= Promise.all(SUPPORTED_LANGUAGE_CODES.map(loadTranslation))
      .then((translations) => new Set([
        'New Conversation',
        ...translations.map((translation) => translation.chat.newConversation),
      ]));
    return (await defaultChatTitles).has(title.trim());
  };
  const replayRecoveryBlockedConversationIds = new Set<string>();
  const pendingConversationDeletionIds = new Set<string>();
  const turnRuntime = createChatTurnRuntime({
    state: {
      read: (id) => getConversationRuntimeSnapshot(get().conversationRuntimeById, id),
      project: (id, runtime, options) => set(state => ({
        ...buildConversationRuntimePatch(state, id, runtime),
        ...(options && "globalLastError" in options ? { lastError: options.globalLastError ?? null } : {}),
      })),
      isDeleted: (id) => deletedConversationIds.has(id),
    },
    cancelTransport: cancelStream,
    settled: (id) => {
      if (!architectTurns.get(id)?.syncInFlight && !isConversationRuntimeActive(turnRuntime.read(id))) {
        architectTurns.delete(id);
      }
      void drainQueuedSubmissions(id);
    },
    directions: {
      attempt: (ids, identity, requestId) => queueRuntime!.markDirectionDelivery(ids, identity, requestId),
      ended: async (ids, identity, requestId) => {
        await queueRuntime?.directionRequestEnded(ids, requestId);
        await queueRuntime?.directionRecoveryRequestEnded(identity.assistantMessageId);
      },
      confirmed: async (ids, identity) => {
        await queueRuntime?.confirmDirections(ids, identity.assistantMessageId);
        await queueRuntime?.confirmDirectionRecovery(identity.assistantMessageId);
      },
      recover: id => queueRuntime?.pause(id),
      pending: id => queueRuntime?.hasDirections(id) ?? false,
    },
  });
  const continuationIntents = new Map<string, QueuedSubmission & { ownerSessionId?: string; ownerTurnId?: string }>();
  const notifiedQueuedSubmissionErrors = new Map<string, string>();
  const queuedAdmissionStops = new Map<string, symbol>();
  let queueRuntime: QueuedSubmissionRuntime | undefined;
  let queueRuntimeLoading: Promise<QueuedSubmissionRuntime> | undefined;
  let queueRuntimeEpoch = 0;
  const getQueueRuntime = (): Promise<QueuedSubmissionRuntime> => {
    const epoch = queueRuntimeEpoch;
    return queueRuntimeLoading ??= import("./chat/chatQueuedSubmissionRuntime").then(({ createQueuedSubmissionRuntime }) => {
    if (epoch !== queueRuntimeEpoch) throw new Error('Queued submission owner has retired.');
    queueRuntime = createQueuedSubmissionRuntime({
      admit: (entry, mutation) => beginChatIntent({ kind: 'queue', conversationId: entry.input.conversationId, id: entry.id }, mutation),
      finish: finishChatIntent,
      blocked: id => isAppShutdownGateActive() || hasUnsavedAssistantResponse(id) ||
        useConversationArchiveStore.getState().archivedConversationIds.has(id) ||
        isConversationRuntimeActive(getConversationRuntimeSnapshot(get().conversationRuntimeById, id)),
      cancelled: id => deletedConversationIds.has(id) || isAppShutdownGateActive(),
      read: id => loadConversationMessages(chatPersistenceAdapters, { conversationId: id, conversations: get().conversations }),
      send: (entry, saved) => get().sendMessage({ ...entry.input, persistedUserMessage: saved,
        ...(entry.direction ? { userMessageId: entry.direction.userMessageId } : {}),
      }, entry),
      publish: message => {
        if (!getOrderedConversationMessages(message.conversation_id).some(item => item.id === message.id)) get().addMessage(message);
      },
      saveImages: (id, images) => {
        const next = { ...get().messageImagesByMessageId, [id]: images };
        if (!persistMessageImageCache(next)) return false;
        set({ messageImagesByMessageId: next });
        return true;
      },
      recovery: value => {
        set({ queuedSubmissionRecoveryByConversationId: value });
        for (const id of notifiedQueuedSubmissionErrors.keys()) {
          if (!value[id]?.error) notifiedQueuedSubmissionErrors.delete(id);
        }
        for (const [id, recovery] of Object.entries(value)) {
          if (!recovery.error || notifiedQueuedSubmissionErrors.get(id) === recovery.error) continue;
          notifiedQueuedSubmissionErrors.set(id, recovery.error);
          notify.actionRequired(i18n.t("agsdl.queueSendFailed", { ns: "agsdl", defaultValue: "Queued message was not sent" }), {
            description: recovery.error,
            notificationKey: `queued-message-failed:${id}`,
            tone: "warning",
            actions: [{
              label: i18n.t("agsdl.retry", { ns: "agsdl", defaultValue: "Retry" }),
              onClick: async () => {
                await get().retryQueuedSubmissions(id);
                const error = get().queuedSubmissionRecoveryByConversationId[id]?.error;
                if (error) throw new Error(error);
              },
            }],
          });
        }
      },
      previews: value => set({ queuedSubmissionPreviews: value }),
      pending: value => set({ pendingQueuedSubmissions: value }),
      attempted: value => set({ attemptedQueuedSubmissions: value }),
    });
    return queueRuntime;
  });
  };
  const toolboxPersistenceTailsByConversationId = new Map<string, Promise<void>>();
  const contextDiagnosticsRequestIds = new Map<string, number>();
  const liveContextDiagnosticsRefreshByConversationId = new Map<
    string,
    LiveContextDiagnosticsRefreshState
  >();
  let awaitingResponseReconciliationScheduled = false;
  const awaitingResponseReconciliationTaskIds = new Set<string>();
  let suppressedSelectionPersistenceCount = 0;
  const pendingArchitectConversationIdsByPlanKey = new Map<string, string>();
  const setComposerDraftConversationAlias = (from: string, to: string, clear?: string) =>
    set((state) => {
      const next = { ...state.composerDraftConversationAliases };
      if (clear) delete next[clear];
      next[from] = to;
      return { composerDraftConversationAliases: next };
    });
  const pendingArchitectConversationDetailsById = new Map<
    string,
    {
      targetBranch: string;
      planId: string;
      title: string;
      fallbackProjectId: string | null;
      fallbackGroupId: string | null;
    }
  >();
  const pendingToolApprovalResolvers = new Map<
    string,
    (resolution: PendingToolApprovalResolution) => void
  >();
  const pendingToolApprovalSettlements = new Map<
    string,
    Promise<PendingToolApprovalResolution>
  >();
  const pendingToolApprovalBeforeEffects = new Map<
    string,
    () => Promise<void>
  >();
  const pendingToolApprovalQueues = new Map<string, Promise<void>>();
  let toolApprovalRuntimeEpoch = 0;
  const pendingAgentCodeReplayRollbacksByConversationId = new Map<
    string,
    () => Promise<void>
  >();
  const pendingAgentCodeReplayMarkersByConversationId = new Map<
    string,
    {
      recoveryKey: string;
      launchedValueJson: string;
    }
  >();
  const launchedAgentCodeReplayConversationIds = new Set<string>();
  let toolResultArtifactSequence = 0;

  const clearPendingAgentCodeReplay = (conversationId: string): void => {
    pendingAgentCodeReplayRollbacksByConversationId.delete(conversationId);
    pendingAgentCodeReplayMarkersByConversationId.delete(conversationId);
    launchedAgentCodeReplayConversationIds.delete(conversationId);
  };

  const forceRollbackPendingAgentCodeReplay = async (
    conversationId: string,
  ): Promise<void> => {
    const rollback = pendingAgentCodeReplayRollbacksByConversationId.get(conversationId);
    if (!rollback) return;
    await rollback();
    clearPendingAgentCodeReplay(conversationId);
    replayRecoveryBlockedConversationIds.delete(conversationId);
  };

  const prepareConversationReplayForDeletion = async (
    conversationId: string,
  ): Promise<void> => {
    stopConversationRuntimeLocally(conversationId);
    try { await turnRuntime.drain(conversationId); }
    catch (error) { console.warn("Assistant stream failed while preparing conversation deletion:", error); }
    await forceRollbackPendingAgentCodeReplay(conversationId);
    clearPendingAgentCodeReplay(conversationId);
    for (const [id, entry] of nativeImageCacheEntries) {
      if (entry.images.some(image => archiveImageConversation(image) === conversationId)) evictNativeImages(id);
    }
    await retireArchiveReaders(conversationId);
  };

  const markPendingAgentCodeReplayLaunched = async (
    conversationId: string,
  ): Promise<void> => {
    const marker = pendingAgentCodeReplayMarkersByConversationId.get(conversationId);
    if (!marker) return;
    await tauriIpc.dbSetAppSetting({
      key: marker.recoveryKey,
      valueJson: marker.launchedValueJson,
    });
    launchedAgentCodeReplayConversationIds.add(conversationId);
  };

  const commitPendingAgentCodeReplay = async (
    conversationId: string,
  ): Promise<void> => {
    const marker = pendingAgentCodeReplayMarkersByConversationId.get(conversationId);
    if (!marker) return;
    await tauriIpc.dbDeleteAppSetting(marker.recoveryKey);
    clearPendingAgentCodeReplay(conversationId);
    replayRecoveryBlockedConversationIds.delete(conversationId);
  };

  const serializeToolApproval = async <T>(
    conversationId: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const previous = pendingToolApprovalQueues.get(conversationId) ?? Promise.resolve();
    let release!: () => void;
    const slot = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.catch(() => undefined).then(() => slot);
    pendingToolApprovalQueues.set(conversationId, queued);
    await previous.catch(() => undefined);
    try {
      return await run();
    } finally {
      release();
      if (pendingToolApprovalQueues.get(conversationId) === queued) {
        pendingToolApprovalQueues.delete(conversationId);
      }
    }
  };

  const getPendingToolApprovalResolverKey = (
    conversationId: string,
    toolCallId: string,
  ): string => `${conversationId}::${toolCallId}`;

  const getArchitectPlanConversationCacheKey = (
    targetBranch: string,
    planId: string,
  ): string => `${targetBranch}::${planId}`;

  const removePendingArchitectConversationFromState = (conversationId: string) => {
    messageLoadPromisesByConversationId.delete(conversationId);
    set((state) => {
      const nextMessages = state.messages.filter(
        (message) => message.conversation_id !== conversationId,
      );
      const nextSelectedConversationId =
        state.selectedConversationId === conversationId
          ? null
          : state.selectedConversationId;
      const nextByMode = { ...state.selectedConversationIdsByMode };
      if (nextByMode.Architect === conversationId) {
        nextByMode.Architect = null;
      }
      const nextConversationRuntimeById = Object.fromEntries(
        Object.entries(state.conversationRuntimeById).filter(
          ([candidateId]) => candidateId !== conversationId,
        ),
      );

      return {
        conversations: state.conversations.filter(
          (conversation) => conversation.id !== conversationId,
        ),
        ...buildMessageState(nextMessages),
        messageLoadStatusByConversationId: Object.fromEntries(
          Object.entries(state.messageLoadStatusByConversationId).filter(
            ([candidateId]) => candidateId !== conversationId,
          ),
        ),
        selectedConversationId: nextSelectedConversationId,
        selectedConversationIdsByMode: nextByMode,
        conversationRuntimeById: nextConversationRuntimeById,
        ...buildLegacyStreamingFlags({
          conversationRuntimeById: nextConversationRuntimeById,
          selectedConversationId: nextSelectedConversationId,
        }),
      };
    });
  };

  const clearPendingArchitectConversationForPlan = (params: {
    targetBranch: string;
    planId: string;
  }) => {
    const cacheKey = getArchitectPlanConversationCacheKey(
      params.targetBranch,
      params.planId,
    );
    const conversationId = pendingArchitectConversationIdsByPlanKey.get(cacheKey);
    pendingArchitectConversationIdsByPlanKey.delete(cacheKey);
    if (
      conversationId &&
      pendingArchitectConversationDetailsById.delete(conversationId)
    ) {
      removePendingArchitectConversationFromState(conversationId);
    }
  };

  const clearPendingArchitectConversationsExcept = (params?: {
    targetBranch: string;
    planId: string;
  }) => {
    const keepKey = params
      ? getArchitectPlanConversationCacheKey(params.targetBranch, params.planId)
      : null;
    const removedConversationIds: string[] = [];
    for (const [planKey, conversationId] of Array.from(
      pendingArchitectConversationIdsByPlanKey.entries(),
    )) {
      if (planKey === keepKey) {
        continue;
      }
      pendingArchitectConversationIdsByPlanKey.delete(planKey);
      if (pendingArchitectConversationDetailsById.delete(conversationId)) {
        removedConversationIds.push(conversationId);
      }
    }
    removedConversationIds.forEach(removePendingArchitectConversationFromState);
  };

  const clearPendingArchitectConversationsForConversationIds = (
    conversationIds: string[],
  ) => {
    if (conversationIds.length === 0) {
      return;
    }

    const removedConversationIds = new Set(conversationIds);
    for (const [planKey, conversationId] of pendingArchitectConversationIdsByPlanKey) {
      if (removedConversationIds.has(conversationId)) {
        pendingArchitectConversationIdsByPlanKey.delete(planKey);
        pendingArchitectConversationDetailsById.delete(conversationId);
      }
    }
  };

  const getPendingArchitectConversationId = (params: {
    targetBranch: string;
    planId: string;
  }): string | null => {
    const conversationId =
      pendingArchitectConversationIdsByPlanKey.get(
        getArchitectPlanConversationCacheKey(params.targetBranch, params.planId),
      ) ?? null;
    if (!conversationId) {
      return null;
    }

    const conversationStillExists = get().conversations.some(
      (conversation) => conversation.id === conversationId,
    );
    if (conversationStillExists) {
      return conversationId;
    }

    clearPendingArchitectConversationForPlan(params);
    return null;
  };

  const loadToolRiskLevelPreference = async (): Promise<ToolRiskLevel> => {
    const value = await loadPreference<ToolRiskLevel>(PREF_KEYS.TOOL_RISK_LEVEL);
    return value || DEFAULT_TOOL_RISK_LEVEL;
  };

  const resolveConversationExecutionContext = (conversationId: string, modeOverride?: "Chat" | "Implement") => {
    const appState = useAppStore.getState();
    if (!modeOverride && appState.mode === "Architect" && !demoWorkflowJourney)
      return resolveProjectExecutionContext({ mode: "Architect", projects: [] });
    const taskState = useTaskStore.getState();
    const base = resolveProjectExecutionContext({
      mode: modeOverride ?? appState.mode,
      projects: [
        ...(appState.standaloneProjects ?? []),
        ...appState.projectGroups.flatMap((group) => group.projects),
      ],
      projectGroups: appState.projectGroups,
      tasks: taskState.tasks,
      conversations: get().conversations,
      conversationId,
      selectedGroupId: modeOverride ? null : appState.selectedGroupId,
      selectedProjectId: modeOverride ? null : appState.selectedProjectId,
      selectedTaskId: modeOverride ? null : appState.selectedTaskId,
      activeRepositoryPath: modeOverride ? null : taskState.activeRepositoryPath,
      workspacePathOverridesByProjectId: modeOverride ? undefined : taskState.activeWorkspacePathOverridesByProjectId,
      branchWorktrees: taskState.branchWorktrees,
      architectExecutionModesByProjectId: appState.activeArchitectPlanId
        ? getPlanExecutionModesByProjectId(
            appState.planNodes,
            appState.activePlanContext?.executionModesByProjectId,
          )
        : undefined,
    });
    const conflict = getConflictAssistantContext(conversationId);
    return conflict ? scopeConflictAssistantExecutionContext(base, conflict) : base;
  };

  const conflictAssistantSelection = (conversationId: string) => {
    const app = useAppStore.getState();
    return {
      mode: app.mode, selectedTaskId: app.selectedTaskId, selectedProjectId: app.selectedProjectId,
      selectedGroupId: app.selectedGroupId, selectedConversationId: get().selectedConversationId,
      conversation: get().conversations.find(conversation => conversation.id === conversationId),
      projects: [...(app.standaloneProjects ?? []), ...app.projectGroups.flatMap(group => group.projects)],
      groups: app.projectGroups,
    };
  };
  const getSelectedConflictInspection = (): string | null => {
    const id = get().selectedConversationId;
    return id && isConflictAssistantContextAllowed(
      getConflictAssistantContext(id), conflictAssistantSelection(id),
    ) ? id : null;
  };
  const assertBlueprintAttachment = (conversationId: string, refs: ChatMessage["context_refs"]) => {
    const ref = refs?.find(item => item.kind === "agsdl")?.agsdl;
    if (ref?.blueprintId === undefined) return;
    if (useAppStore.getState().mode !== "Architect" || ref.conversationId !== conversationId ||
        selectedBlueprintForConversation(conversationId)?.id !== ref.blueprintId || !isAgsdlChatContextCurrent(ref))
      throw buildSendError(i18n.t("agsdl.staleChatSelection", { ns: "agsdl" }));
  };

  const assertImplementConversationContext = (conversationId: string) => {
    const conversation = get().conversations.find(conversation => conversation.id === conversationId);
    if (!demoWorkflowJourney && conversation?.scope_mode === "Architect" &&
        (useAppStore.getState().mode !== "Architect" || !selectedBlueprintForConversation(conversationId)))
      throw buildSendError("Open the editable blueprint before sending to its conversation.");
    const taskId = conversation?.task_id;
    assertLegacyTaskOwnership(taskId ? useTaskStore.getState().getTaskById(taskId) : undefined, taskId ?? undefined);
    if (conversation?.scope_mode === 'Implement' && !conversation.task_id && !getConflictAssistantContext(conversationId)) {
      throw buildSendError('Open the conflict assistant from a verified Git context before sending.');
    }
  };
  const assertConflictAssistantSend = async (conversationId: string, taskId?: string | null) => {
    const conflict = getConflictAssistantContext(conversationId);
    assertImplementConversationContext(conversationId);
    if (!conflict) return;
    if (taskId) throw buildSendError('A conflict inspection cannot send into a task.');
    await revalidateConflictAssistantContext(conflict, conflictAssistantSelection(conversationId), tauriIpc, useTaskStore.getState().tasks);
    if (!isConflictAssistantContextAllowed(conflict, conflictAssistantSelection(conversationId))) {
      throw buildSendError('Conflict context changed during verification.');
    }
  };

  const resolveConversationImplementTask = (
    conversationId: string,
    executionContext: ProjectExecutionContext,
    selectedTaskId?: string | null,
  ): ImplementTask | undefined => {
    const taskState = useTaskStore.getState();
    const conversationTaskId =
      get().conversations.find((conversation) => conversation.id === conversationId)
        ?.task_id ?? null;
    const taskId =
      conversationTaskId ||
      executionContext.taskId ||
      selectedTaskId ||
      null;
    return taskId ? taskState.getTaskById(taskId) : undefined;
  };

  const filterToolIdsForImplementTask = (
    toolIds: string[],
    task: ImplementTask | undefined,
  ): string[] => {
    if (!task) {
      return toolIds;
    }
    const persistedTargets = task.execution_targets ?? [];
    const legacyProjectIds = Array.from(new Set([
      ...(task.project_ids || []),
      task.project_id,
    ].filter((projectId): projectId is string => Boolean(projectId))));
    const resolutions = persistedTargets.length > 0
      ? persistedTargets.map((target) => ({
          projectId: target.projectId,
          resolution: resolveProjectExecutionMode({
            project: useAppStore.getState().getProjectById(target.projectId),
            target,
          }),
        }))
      : legacyProjectIds.map((projectId) => ({
          projectId,
          resolution: resolveProjectExecutionMode({
            project: useAppStore.getState().getProjectById(projectId),
          }),
        }));
    const gitToolsUnavailable = resolutions.length > 0 &&
      resolutions.every(({ resolution }) => resolution.mode !== 'git');
    return toolIds.filter((toolId) =>
      !(isStandaloneImplementTask(task) && ARCHITECT_TASK_ONLY_TOOL_IDS.has(toolId)) &&
      !(gitToolsUnavailable && isGitToolId(toolId))
    );
  };

  const filterToolIdsForArchitectPlan = (
    toolIds: string[],
    executionContext: ProjectExecutionContext,
    capturedPlan?: ArchitectPlanRecord | null,
  ): string[] => {
    const appState = useAppStore.getState();
    const nodes = capturedPlan === undefined ? appState.planNodes : capturedPlan?.nodes ?? [];
    const executionModes = capturedPlan === undefined
      ? appState.activePlanContext?.executionModesByProjectId : capturedPlan?.executionModesByProjectId;
    const planProjectIds = new Set<string>();
    for (const node of nodes ?? []) {
      for (const projectId of node.projectIds ?? []) {
        if (projectId) planProjectIds.add(projectId);
      }
      if (node.projectId) planProjectIds.add(node.projectId);
      for (const projectId of Object.keys(node.executionModesByProjectId ?? {})) {
        planProjectIds.add(projectId);
      }
    }
    for (const projectId of Object.keys(
      executionModes ?? {},
    )) {
      planProjectIds.add(projectId);
    }
    if (planProjectIds.size === 0 && executionContext.focusedProjectId) {
      planProjectIds.add(executionContext.focusedProjectId);
    }
    const projectIds = Array.from(planProjectIds);
    const gitToolsUnavailable = projectIds.length > 0 && projectIds.every((projectId) =>
      resolvePlanProjectExecutionMode({
        projectId,
        nodes,
        executionModesByProjectId: executionModes,
        project: appState.getProjectById(projectId),
      }) !== 'git'
    );
    return gitToolsUnavailable
      ? toolIds.filter((toolId) => !isGitToolId(toolId))
      : toolIds;
  };

  const formatStandaloneArchitectToolUnavailable = (toolName: string): string =>
    `${toolName} is unavailable for standalone tasks. Use the conversation and the tools available for this independent task instead.`;

  const assertStandaloneTaskExecutionContextReady = (
    task: ImplementTask | undefined,
  ): void => {
    if (!isStandaloneImplementTask(task)) {
      return;
    }
    const appState = useAppStore.getState();
    const executionTask = retargetImplementTaskForSelection(task, {
      standaloneProjects: appState.standaloneProjects,
      projectGroups: appState.projectGroups,
      selectedGroupId: appState.selectedGroupId,
      selectedProjectId: appState.selectedProjectId,
    });
    if (executionTask.draft) {
      throw buildSendError(
        "This standalone task is still a draft. Send a first description so Macro can initialize its repository and branch before starting the agent.",
      );
    }

    const projectIds = new Set(
      [
        ...(Array.isArray(executionTask.project_ids) ? executionTask.project_ids : []),
        executionTask.project_id ?? null,
        ...(Array.isArray(executionTask.execution_targets)
          ? executionTask.execution_targets
              .map((target) => target.projectId)
              .filter((projectId): projectId is string => Boolean(projectId))
          : []),
      ].filter((projectId): projectId is string => Boolean(projectId)),
    );
    const executionTargets = Array.isArray(executionTask.execution_targets)
      ? executionTask.execution_targets
      : [];
    const hasExecutionTargets = executionTargets.length > 0;
    const hasRequiredBranches = hasExecutionTargets
      ? executionTargets.every((target) => {
          const resolution = resolveProjectExecutionMode({
            project: appState.getProjectById(target.projectId),
            target,
          });
          return resolution.mode !== 'git' || Boolean(target.branchName?.trim());
        })
      : Boolean(executionTask.branch_name?.trim());

    if (projectIds.size === 0 || !hasRequiredBranches) {
      throw buildSendError(
        "This standalone task is missing its execution target, repository, or branch. Reopen the task or recreate it so Macro can initialize the worktree before contacting the agent.",
      );
    }
    if (!hasExecutionTargets) {
      devLogger.warn(
        "Standalone task has no execution_targets; falling back to project/branch routing.",
        {
          taskId: executionTask.id,
          projectIds: Array.from(projectIds),
          branchName: executionTask.branch_name,
        },
      );
    }
  };

  const canPromoteContextProjectsForTask = (
    task: ImplementTask | undefined,
  ): task is ImplementTask =>
    Boolean(
      task &&
        task.task_source === "architect" &&
        task.plan_id &&
        (task.plan_storage_branch || task.plan_target_branch),
    );

  const formatContextPromotionUnavailableToolResult = (
    toolName: string,
    projectIds: string[],
  ): string => {
    const appState = useAppStore.getState();
    const labels = projectIds
      .map((projectId) => {
        const project = appState.getProjectById(projectId);
        return project?.name || projectId;
      })
      .join(", ");
    return (
      `Cannot execute ${toolName} on context-only ` +
      `project${projectIds.length === 1 ? "" : "s"} ${labels}: ` +
      "context promotion is only available for Architect tasks."
    );
  };

  const resolveContextPromotionRequest = (params: {
    conversationId: string;
    executionContext: ProjectExecutionContext;
    selectedTaskId?: string | null;
    toolName: string;
    args: Record<string, unknown>;
    resolveExplicitMutatingToolProjectTargets: (
      toolName: string,
      args: Record<string, unknown>,
      options: {
        workspacePath?: string | null;
        defaultWorkspacePath?: string | null;
        workspacePathsByProjectId?: Record<string, string>;
        projectId?: string | null;
        focusedProjectId?: string | null;
        groupId?: string | null;
        projectMounts?: ProjectExecutionContext["projectMounts"];
        virtualRootEnabled?: boolean;
      },
    ) => string[];
  }): {
    task: ImplementTask | undefined;
    projectIds: string[];
    unavailableResult: string | null;
  } => {
    const task = resolveConversationImplementTask(
      params.conversationId,
      params.executionContext,
      params.selectedTaskId,
    );
    const explicitProjectTargets = params.resolveExplicitMutatingToolProjectTargets(
      params.toolName,
      params.args,
      {
        workspacePath: params.executionContext.workspacePath,
        defaultWorkspacePath: params.executionContext.defaultWorkspacePath,
        projectId: params.executionContext.projectId,
        focusedProjectId: params.executionContext.focusedProjectId,
        groupId: params.executionContext.groupId,
        projectMounts: params.executionContext.projectMounts,
        virtualRootEnabled: params.executionContext.virtualRootEnabled,
        workspacePathsByProjectId: params.executionContext.workspacePathsByProjectId,
      },
    );
    const contextProjectIdSet = new Set(
      task?.context_project_ids?.length
        ? task.context_project_ids
        : params.executionContext.contextProjectIds,
    );
    const actionableProjectIdSet = new Set(params.executionContext.actionableProjectIds);
    const projectIds = explicitProjectTargets.filter(
      (projectId) =>
        contextProjectIdSet.has(projectId) &&
        !actionableProjectIdSet.has(projectId),
    );

    if (projectIds.length === 0) {
      return { task, projectIds, unavailableResult: null };
    }

    if (!canPromoteContextProjectsForTask(task)) {
      return {
        task,
        projectIds,
        unavailableResult: formatContextPromotionUnavailableToolResult(
          params.toolName,
          projectIds,
        ),
      };
    }

    return { task, projectIds, unavailableResult: null };
  };

  const updateAssistantToolTraceStatus = (
    assistantMessageId: string,
    toolCallId: string,
    status: ToolTrace["status"],
    fallbackTrace?: Pick<ToolTrace, "tool_name" | "detail">,
  ) => {
    set((state) => {
      const targetIndex = state.messageIndexById[assistantMessageId];
      const currentMessage =
        typeof targetIndex === "number" ? state.messages[targetIndex] : undefined;
      if (!currentMessage) {
        return state;
      }

      let currentTraces = currentMessage.tool_traces ?? [];
      const missingTrace = fallbackTrace && !currentTraces.some((trace) => trace.tool_call_id === toolCallId);
      if (missingTrace) currentTraces = [...currentTraces, { ...fallbackTrace, tool_call_id: toolCallId, status }];
      if (currentTraces.length === 0) {
        return state;
      }

      let didChange = Boolean(missingTrace);
      const nextToolTraces = currentTraces.map((trace) => {
        if (trace.tool_call_id !== toolCallId || trace.status === status) {
          return trace;
        }
        didChange = true;
        return { ...trace, status };
      });

      if (!didChange) {
        return state;
      }

      const nextMessage = {
        ...currentMessage,
        tool_traces: nextToolTraces,
      };
      const nextMessages = [...state.messages];
      nextMessages[targetIndex] = nextMessage;
      const nextMessagesByConversationId = {
        ...state.messagesByConversationId,
        [currentMessage.conversation_id]: sortMessagesChronologically(
          getConversationMessagesFromState(state, currentMessage.conversation_id).map(
            (message) => (message.id === assistantMessageId ? nextMessage : message),
          ),
        ),
      };

      return {
        messages: nextMessages,
        messagesByConversationId: nextMessagesByConversationId,
      };
    });
  };

  const approvalMutationVersions = new Map<string, number>();

  const clearConversationSecurityState = (conversationId: string, preserveInterrupted = false) => {
    if (preserveInterrupted && get().pendingToolApprovalByConversationId[conversationId]?.recoveryState === "interrupted") return;
    const pendingApproval = get().pendingToolApprovalByConversationId[conversationId];
    if (pendingApproval || get().hydrationStatus === "hydrating") {
      if (pendingApproval) updateAssistantToolTraceStatus(pendingApproval.assistantMessageId, pendingApproval.toolCallId, "denied");
      const message = pendingApproval ? get().getConversationMessages(conversationId).find((candidate) => candidate.id === pendingApproval.assistantMessageId) : null;
      void (async () => {
        if (message) await persistAssistantPartialStreamResult(message);
        await persistToolApprovalRecovery(conversationId, null);
      })().catch((error) => set({ lastError: toServiceError(error).message }));
    }
    approvalMutationVersions.set(conversationId, (approvalMutationVersions.get(conversationId) ?? 0) + 1);
    if (pendingApproval) {
      const resolverKey = getPendingToolApprovalResolverKey(
        conversationId,
        pendingApproval.toolCallId,
      );
      pendingToolApprovalResolvers.get(resolverKey)?.({ kind: "deny" });
      pendingToolApprovalResolvers.delete(resolverKey);
    }

    set((state) => {
      if (
        !state.pendingToolApprovalByConversationId[conversationId] &&
        !state.conversationApprovalGrantsByConversationId[conversationId]
      ) {
        return state;
      }

      const nextPendingApprovals = { ...state.pendingToolApprovalByConversationId };
      const nextGrants = { ...state.conversationApprovalGrantsByConversationId };
      delete nextPendingApprovals[conversationId];
      delete nextGrants[conversationId];

      return {
        pendingToolApprovalByConversationId: nextPendingApprovals,
        conversationApprovalGrantsByConversationId: nextGrants,
      };
    });
  };

  const resolvingInterruptedApprovals = new Set<string>();
  const resolveInterruptedToolApproval = async (conversationId: string, resume: boolean) => {
    const approval = get().pendingToolApprovalByConversationId[conversationId];
    if (approval?.recoveryState !== "interrupted" || resolvingInterruptedApprovals.has(conversationId)) return;
    const conversation = get().conversations.find((candidate) => candidate.id === conversationId);
    const task = conversation?.task_id ? useTaskStore.getState().getTaskById(conversation.task_id) : null;
    if (!conversation || task?.status === "Completed" || useConversationArchiveStore.getState().archivedConversationIds.has(conversationId)) {
      clearConversationSecurityState(conversationId);
      return;
    }
    resolvingInterruptedApprovals.add(conversationId);
    try {
      await ensureMessagesLoadedForConversation(conversationId);
      if (get().pendingToolApprovalByConversationId[conversationId] !== approval) return;
      // The marker remains a retry action even if closing the trace or sending fails.
      updateAssistantToolTraceStatus(approval.assistantMessageId, approval.toolCallId, "denied");
      const message = get().getConversationMessages(conversationId).find((candidate) => candidate.id === approval.assistantMessageId);
      if (!message) throw new Error("The interrupted tool request could not be loaded.");
      await persistAssistantPartialStreamResult(message);
      if (get().pendingToolApprovalByConversationId[conversationId] !== approval) return;
      if (resume) {
        if (get().selectedConversationId !== conversationId || useAppStore.getState().mode !== conversation.scope_mode) {
          throw new Error(i18n.t('chat.toolApprovalResumeContext', 'Open this conversation in its original mode before resuming.'));
        }
        const result = await get().sendMessage({
          conversationId, taskId: conversation.task_id, contextRefs: [],
          content: i18n.t('chat.toolApprovalResumePrompt', 'Resume the interrupted work. The previous tool approval expired and grants no permission. Inspect the current workspace and tool policy, verify prior effects before repeating any action, and propose a fresh request when approval is required.'),
        });
        if (result.status === "cancelled") throw new Error(i18n.t('chat.toolApprovalResumeCancelled', 'The new turn did not start. You can resume again.'));
      }
      if (get().pendingToolApprovalByConversationId[conversationId] !== approval) return;
      await persistToolApprovalRecovery(conversationId, null);
      if (get().pendingToolApprovalByConversationId[conversationId] === approval) clearConversationSecurityState(conversationId);
    } finally {
      resolvingInterruptedApprovals.delete(conversationId);
    }
  };

  const persistAiSelections = () => {
    if (!aiSelectionsLoaded) return;
    void selectionPersistence.track(savePreference(PREF_KEYS.AI_CONTEXT_SELECTIONS, aiSelections));
  };

  const withSuppressedSelectionPersistence = async <T>(
    run: () => Promise<T> | T,
  ): Promise<T> => {
    suppressedSelectionPersistenceCount += 1;
    try {
      return await run();
    } finally {
      suppressedSelectionPersistenceCount = Math.max(
        0,
        suppressedSelectionPersistenceCount - 1,
      );
    }
  };

  const getCurrentSelection = (): PersistedAISelection | null => {
    const providerState = useProviderStore.getState();
    if (!providerState.selectedProviderId || !providerState.selectedModelId) {
      return null;
    }

    return {
      providerId: providerState.selectedProviderId,
      modelId: providerState.selectedModelId,
      reasoningEffort: providerState.selectedReasoningEffort,
      updatedAt: new Date().toISOString(),
    };
  };

  const getConversationPersistedSelection = (
    conversationId: string | null,
  ): PersistedAISelection | null => {
    if (!conversationId) {
      return null;
    }

    const conversation = get().conversations.find(
      (candidate) => candidate.id === conversationId,
    );
    if (!conversation?.provider_id || !conversation.model_id) {
      return null;
    }

    return {
      providerId: conversation.provider_id,
      modelId: conversation.model_id,
      reasoningEffort: conversation.reasoning_effort ?? null,
      updatedAt: conversation.updated_at || new Date().toISOString(),
    };
  };

  const persistConversationAISelection = (
    conversationId: string | null,
    selection: PersistedAISelection | null,
  ) => {
    if (!conversationId || !selection?.providerId || !selection.modelId) {
      return;
    }

    const currentConversation = get().conversations.find(
      (conversation) => conversation.id === conversationId,
    );
    if (!currentConversation) {
      return;
    }

    const nextReasoningEffort = selection.reasoningEffort ?? null;
    if (
      currentConversation.provider_id === selection.providerId &&
      currentConversation.model_id === selection.modelId &&
      currentConversation.reasoning_effort === nextReasoningEffort
    ) {
      return;
    }

    set((state) => ({
      conversations: state.conversations.map((conversation) =>
        conversation.id === conversationId
          ? {
              ...conversation,
              provider_id: selection.providerId,
              model_id: selection.modelId,
              reasoning_effort: nextReasoningEffort,
            }
          : conversation,
      ),
    }));

    if (!tauriIpc.isTauriAvailable()) {
      return;
    }

    void selectionPersistence.track(tauriIpc.updateConversationAISelection({
      id: conversationId,
      providerId: selection.providerId,
      modelId: selection.modelId,
      reasoningEffort: nextReasoningEffort,
    })).catch((error) => {
      console.warn(
        "Failed to persist conversation AI choice:",
        toServiceError(error).message,
      );
    });
  };

  const providerHasAuthSession = (provider: {
    providerType: string;
    authStatus?: string;
  }): boolean => {
    if (provider.providerType === "chatgpt") {
      return ["authenticated", "refreshing", "expired"].includes(
        provider.authStatus ?? "",
      );
    }

    if (provider.providerType === "copilot") {
      return provider.authStatus === "connected";
    }

    return false;
  };

  const resolveConversationMetadataProviderContext = async (params: {
    providerId: string;
    modelId: string;
    reasoningEffort?: ReasoningEffort | null;
  }) => {
    const providerState = useProviderStore.getState();
    const providerConfig = providerState.providerConfigs.find(
      (candidate) => candidate.id === params.providerId,
    );
    if (!providerConfig || !providerConfig.isEnabled) {
      throw new Error("The selected provider is no longer available.");
    }

    const apiKey =
      providerConfig.isLocal || providerHasAuthSession(providerConfig)
        ? providerConfig.apiKey
        : await providerState.resolveProviderApiKey(params.providerId);

    return {
      providerId: params.providerId,
      providerType: providerConfig.providerType,
      baseUrl: providerConfig.baseUrl,
      apiKey,
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
    };
  };

  const resolveMetadataGenerationProviderContext = async (fallback: {
    providerId: string;
    providerType?: string;
    baseUrl?: string;
    apiKey?: string;
    modelId: string;
    reasoningEffort?: ReasoningEffort | null;
  }) => {
    const providerState = useProviderStore.getState();
    const metadataModelConfig = await loadMetadataModelConfig({
      providerConfigs: providerState.providerConfigs,
      modelsByProvider: providerState.modelsByProvider,
      getAvailableReasoningEfforts: providerState.getAvailableReasoningEfforts,
    });

    if (metadataModelConfig?.mode === "dedicated") {
      return await resolveConversationMetadataProviderContext({
        providerId: metadataModelConfig.providerId,
        modelId: metadataModelConfig.modelId,
        reasoningEffort: metadataModelConfig.reasoningEffort,
      });
    }

    if (fallback.providerType && fallback.baseUrl !== undefined) {
      return {
        providerId: fallback.providerId,
        providerType: fallback.providerType,
        baseUrl: fallback.baseUrl,
        apiKey: fallback.apiKey,
        modelId: fallback.modelId,
        reasoningEffort: fallback.reasoningEffort,
      };
    }

    return await resolveConversationMetadataProviderContext({
      providerId: fallback.providerId,
      modelId: fallback.modelId,
      reasoningEffort: fallback.reasoningEffort,
    });
  };

  const commitAiSelections = (nextSelections: PersistedAIContextSelections) => {
    aiSelections = nextSelections;
    persistAiSelections();
  };

  const persistSelectionForContext = (
    mode: AppMode,
    conversationId: string | null,
  ) => {
    const selection = getCurrentSelection();
    if (!selection) return;

    const nextSelections = cloneAIContextSelections(aiSelections);
    if (!upsertSelectionForContext(nextSelections, mode, conversationId, selection)) {
      return;
    }

    commitAiSelections(nextSelections);
    persistConversationAISelection(conversationId, selection);
  };

  const persistSelectionForConversationSwitch = (
    mode: AppMode,
    previousConversationId: string | null,
    nextConversationId: string | null,
  ) => {
    if (!previousConversationId || previousConversationId === nextConversationId) {
      return;
    }
    persistSelectionForContext(mode, previousConversationId);
  };

  const removeConversationSelectionData = (conversationId: string) => {
    const nextSelections = cloneAIContextSelections(aiSelections);
    if (
      !removeConversationSelectionDataFromState(nextSelections, conversationId)
    ) {
      return;
    }

    commitAiSelections(nextSelections);
  };

  const runAiSelectionRestore = async (params: {
    lifecycle?: LifecycleContext;
    mode: AppMode;
    conversationId: string | null;
    preferredProviderId?: string | null;
    requestId?: number;
    activeContextKey?: ChatContextKey | null;
    shouldShowResolving?: boolean;
    clearPendingArchitectPlanSwitchRequestId?: boolean;
    isOwnerCurrent?: () => boolean;
  }): Promise<boolean> => {
    const lifecycle = params.lifecycle;
    lifecycle?.assertActive();
    const stateAtStart = get();
    if (params.isOwnerCurrent?.() === false || stateAtStart.selectedConversationId !== params.conversationId ||
        useAppStore.getState().mode !== params.mode ||
        (params.requestId !== undefined && stateAtStart.selectionRequestId !== params.requestId)) {
      return false;
    }
    const requestId = params.requestId ?? stateAtStart.selectionRequestId + 1;

    set({
      selectionRequestId: requestId,
      ...(params.activeContextKey !== undefined
        ? { activeContextKey: params.activeContextKey }
        : {}),
      ...(params.clearPendingArchitectPlanSwitchRequestId
        ? { pendingArchitectPlanSwitchRequestId: null }
        : {}),
      ...(params.shouldShowResolving ?? true
        ? { restoreStatus: "resolving" as const }
        : {}),
      lastError: null,
    });

    const isCurrentRequest = () => {
      const state = get();
      if (params.isOwnerCurrent?.() === false || state.selectionRequestId !== requestId ||
          state.selectedConversationId !== params.conversationId ||
          useAppStore.getState().mode !== params.mode) {
        return false;
      }
      if (
        params.activeContextKey !== undefined &&
        state.activeContextKey !== params.activeContextKey
      ) {
        return false;
      }
      if (
        typeof params.activeContextKey === "string" &&
        !isChatContextKeyCurrent(params.activeContextKey)
      ) {
        return false;
      }
      return true;
    };

    try {
      const { initialProviderConfigStatus, lastError: providerConfigError } = useProviderStore.getState();
      if (initialProviderConfigStatus === "pending" || initialProviderConfigStatus === "error") {
        // Bootstrap reapplies the active context after the first provider load.
        // Keep the transcript visible and retain the saved selection meanwhile.
        set({
          restoreStatus: "ready",
          lastError: initialProviderConfigStatus === "error" ? providerConfigError : null,
        });
        return false;
      }

      const nextSelections = cloneAIContextSelections(aiSelections);
      let selectionsChanged = false;
      let appliedSelection: PersistedAISelection | null = null;
      let restoreMessage: string | null = null;
      const currentSelection = getCurrentSelection();
      const resolutionPlan = buildAISelectionRestorePlan({
        selections: aiSelections,
        mode: params.mode,
        conversationId: params.conversationId,
        preferredProviderId: params.preferredProviderId ?? null,
        currentSelection,
        persistedConversationSelection: getConversationPersistedSelection(
          params.conversationId,
        ),
      });

      await withSuppressedSelectionPersistence(async () => {
        lifecycle?.assertActive();
        for (const step of resolutionPlan) {
          if (!isCurrentRequest()) {
            return;
          }

          if (step.kind === "candidate") {
            const committed = await useProviderStore
              .getState()
              .commitRestoredSelection(
                {
                  providerId: step.selection.providerId!,
                  modelId: step.selection.modelId!,
                  reasoningEffort: step.selection.reasoningEffort ?? null,
                },
                { isActive: isCurrentRequest, lifecycle },
              );
            lifecycle?.assertActive();

            if (!isCurrentRequest()) {
              return;
            }

            if (committed) {
              appliedSelection = {
                providerId: committed.providerId,
                modelId: committed.modelId,
                reasoningEffort: committed.reasoningEffort,
                updatedAt: new Date().toISOString(),
              };
              selectionsChanged =
                upsertSelectionForContext(
                  nextSelections,
                  params.mode,
                  params.conversationId,
                  appliedSelection,
                ) || selectionsChanged;
              return;
            }

            selectionsChanged =
              step.invalidate(nextSelections) || selectionsChanged;
            continue;
          }

          if (step.kind === "provider_fallback") {
            const committed = await useProviderStore
              .getState()
              .commitRestoredSelection(
                {
                  providerId: step.providerId,
                  modelId: null,
                  reasoningEffort: null,
                },
                { isActive: isCurrentRequest, lifecycle },
              );
            lifecycle?.assertActive();

            if (!isCurrentRequest()) {
              return;
            }

            if (committed) {
              appliedSelection = {
                providerId: committed.providerId,
                modelId: committed.modelId,
                reasoningEffort: committed.reasoningEffort,
                updatedAt: new Date().toISOString(),
              };
              selectionsChanged =
                upsertSelectionForContext(
                  nextSelections,
                  params.mode,
                  params.conversationId,
                  appliedSelection,
                ) || selectionsChanged;
              return;
            }

            continue;
          }

          const providerConfigs = useProviderStore
            .getState()
            .providerConfigs.filter((provider) => providerHasCredentials(provider));
          // Prefer the managed default only after trying the saved selections.
          const fallbackPriority = (providerId: string) => {
            if (step.excludedProviderIds.includes(providerId)) return 2;
            return providerId === MACRO_AI_PROVIDER_ID ? 0 : 1;
          };
          providerConfigs.sort((left, right) => fallbackPriority(left.id) - fallbackPriority(right.id));

          for (const provider of providerConfigs) {
            if (!isCurrentRequest()) {
              return;
            }

            const committed = await useProviderStore
              .getState()
              .commitRestoredSelection(
                {
                  providerId: provider.id,
                  modelId: provider.id === MACRO_AI_PROVIDER_ID ? MACRO_AI_DEFAULT_MODEL_ID : null,
                  reasoningEffort: null,
                },
                { isActive: isCurrentRequest, lifecycle },
              );
            lifecycle?.assertActive();

            if (!isCurrentRequest()) {
              return;
            }

            if (!committed) {
              continue;
            }

            appliedSelection = {
              providerId: committed.providerId,
              modelId: committed.modelId,
              reasoningEffort: committed.reasoningEffort,
              updatedAt: new Date().toISOString(),
            };
            selectionsChanged =
              upsertSelectionForContext(
                nextSelections,
                params.mode,
                params.conversationId,
                appliedSelection,
              ) || selectionsChanged;
            return;
          }
        }

        if (!isCurrentRequest()) {
          return;
        }

        useProviderStore.setState({
          selectedProviderId: null,
          selectedModelId: null,
          selectedReasoningEffort: null,
        });
        restoreMessage =
          "No available provider or model could be restored for this conversation.";
      });
      lifecycle?.assertActive();

      if (!isCurrentRequest()) {
        return false;
      }

      if (selectionsChanged) {
        commitAiSelections(nextSelections);
      }
      persistConversationAISelection(params.conversationId, appliedSelection);

      set((current) => ({
        restoreStatus: "ready",
        lastError: restoreMessage,
        ...(params.clearPendingArchitectPlanSwitchRequestId
          ? { pendingArchitectPlanSwitchRequestId: null }
          : {}),
        selectionRequestId: current.selectionRequestId,
      }));

      return appliedSelection !== null;
    } catch (error) {
      lifecycle?.assertActive();
      const normalized = toServiceError(error);
      if (isCurrentRequest()) {
        set({
          restoreStatus: "error",
          ...(params.clearPendingArchitectPlanSwitchRequestId
            ? { pendingArchitectPlanSwitchRequestId: null }
            : {}),
          lastError: normalized.message,
        });
      }
      return false;
    }
  };

  const pruneConversationSelections = (conversations: Conversation[]) => {
    const nextSelections = pruneAIContextSelections(
      aiSelections,
      conversations.map((conversation) => conversation.id),
    );
    if (nextSelections !== aiSelections) {
      aiSelections = nextSelections;
      persistAiSelections();
    }
  };

  const waitForHydration = async (): Promise<void> => {
    if (get().hydrationStatus !== "hydrating" || !hydrationPromise) {
      return;
    }

    try {
      await hydrationPromise;
    } catch {
      // A failed hydration already updates store state.
    }
  };

  const markConversationMessagesReady = (conversationId: string) => {
    set((state) => ({
      messageLoadStatusByConversationId: {
        ...state.messageLoadStatusByConversationId,
        [conversationId]: "ready",
      },
    }));
  };

  const reconcileResponseCopies = async (persisted: ChatMessage[], recovered: ChatMessage[]) => {
    const merged = mergeRecoveredAssistantResponses(persisted, recovered);
    for (const messageId of merged.reconciledMessageIds) {
      const copy = recovered.find(message => message.id === messageId)!;
      try {
        await turnRuntime.drain(copy.conversation_id);
        await recoverChatResponse(copy, async () => {}, () => removeUnsavedAssistantResponseFromStorage(messageId));
      } catch (error) {
        // This branch only handles byte-equivalent persisted response copies.
        // Their content is recoverable already. Keep the browser copy and its
        // native reservation when the provider outcome is unknown, without
        // mislabelling the saved content as a failed write that blocks all sends.
        // Native admission still decides whether a distinct turn may start.
        if (toServiceError(error).message.includes('chat_admission_response_outcome_unknown')) continue;
        const failed = { ...copy, persistence_state: 'failed' as const, persistence_error: toServiceError(error).message };
        merged.messages = merged.messages.map(message => message.id === messageId ? failed : message);
      }
    }
    return merged;
  };

  const replaceLoadedConversationMessages = async (
    conversationId: string,
    messages: ChatMessage[],
  ) => {
    const recoveredMessages = get()
      .getConversationMessages(conversationId)
      .filter((message) => message.persistence_state !== undefined);
    const mergedConversation = await reconcileResponseCopies(messages, recoveredMessages);
    set((state) => {
      const nextMessages = [
        ...state.messages.filter(
          (message) => message.conversation_id !== conversationId,
        ),
        ...mergedConversation.messages,
      ];
      return {
        ...buildMessageState(nextMessages),
        messageLoadStatusByConversationId: {
          ...state.messageLoadStatusByConversationId,
          [conversationId]: "ready" as const,
        },
      };
    });
  };

  const hydrateNativeMessageImages = async (
    messages: ChatMessage[], lifecycle?: LifecycleContext,
  ): Promise<void> => {
    if (!chatPersistenceAdapters.isTauriAvailable()) return;
    const generation = nativeImageLoadGeneration;
    const visibleIds = new Set<string>();
    for (const message of [...messages].reverse()) {
      lifecycle?.assertActive();
      if (generation !== nativeImageLoadGeneration || deletedConversationIds.has(message.conversation_id)) return;
      if (message.role !== 'user' && !message.portable_history && !message.has_restored_images) continue;
      if (hydratedImageMessageIds.has(message.id)) {
        const entry = nativeImageCacheEntries.get(message.id);
        if (entry) {
          nativeImageCacheEntries.delete(message.id);
          nativeImageCacheEntries.set(message.id, entry);
          visibleIds.add(message.id);
        }
        continue;
      }
      let pending = nativeImageLoadPromises.get(message.id);
      if (!pending) {
        if (message.portable_history) {
          const owner = nativeImageScope;
          pending = owner.track((async () => {
            const images = await loadArchiveMessageImages(message, owner);
            try {
              lifecycle?.assertActive(); owner.assertActive();
              if (generation !== nativeImageLoadGeneration || deletedConversationIds.has(message.conversation_id) ||
                  !get().messages.some(current => current.id === message.id && current.conversation_id === message.conversation_id)) {
                releaseArchiveImages(images); return;
              }
              if (!images.length) hydratedImageMessageIds.add(message.id);
              else if (!cacheNativeImages(message.id, images, true)) throw new Error('archive_image_cache_capacity');
            } catch (error) { releaseArchiveImages(images); throw error; }
          })());
          nativeImageLoadPromises.set(message.id, pending);
        } else {
        const readBytes = message.has_restored_images ? restoredImageReadBytes : nativeImageReadBytes;
        const readCount = message.has_restored_images ? restoredImageReadCount : nativeImageReadCount;
        if (!makeNativeImageRoom(readBytes, readCount, visibleIds)) continue;
        nativeImageReservedBytes += readBytes;
        nativeImageReservedCount += readCount;
        pending = nativeImageScope.track((async () => {
          let reserved = true;
          try {
            const images = message.has_restored_images
              ? await tauriIpc.chatAdmissionRestoredMessageImages(message.id)
              : (await tauriIpc.dbPilotMessageImages(message.id)).map(image => ({ id: image.attachmentId,
                mimeType: image.mimeType, dataUrl: image.readyDataURL, createdAt: message.timestamp }));
            lifecycle?.assertActive();
            if (generation !== nativeImageLoadGeneration || deletedConversationIds.has(message.conversation_id) ||
                !get().messages.some(current => current.id === message.id && current.conversation_id === message.conversation_id)) return;
            // Release this read's reservation when exchanging it for actual cache usage.
            nativeImageReservedBytes -= readBytes;
            nativeImageReservedCount -= readCount;
            reserved = false;
            if (images.length > readCount || images.reduce((total, image) =>
              total + 2 * image.dataUrl.length, 0) > readBytes) return;
            if (!images.length) hydratedImageMessageIds.add(message.id);
            else cacheNativeImages(message.id, images, message.has_restored_images);
          } finally {
            if (reserved) {
              nativeImageReservedBytes -= readBytes;
              nativeImageReservedCount -= readCount;
            }
          }
        })());
        nativeImageLoadPromises.set(message.id, pending);
        }
      }
      try { await pending; } catch (error) {
        // A failed native read preserves legacy images and can be retried.
        if ((message.portable_history || message.has_restored_images) && !isLifecycleStopped(error) &&
            generation === nativeImageLoadGeneration && !deletedConversationIds.has(message.conversation_id)) {
          set({ lastError: `${i18n.t('chat.archive.resources')}: ${toServiceError(error).message}` });
        }
      } finally {
        if (nativeImageLoadPromises.get(message.id) === pending) nativeImageLoadPromises.delete(message.id);
      }
      if (nativeImageCacheEntries.has(message.id)) visibleIds.add(message.id);
      lifecycle?.assertActive();
    }
  };

  const ensureMessagesLoadedForConversation = async (
    conversationId: string,
    lifecycle?: LifecycleContext,
  ): Promise<void> => {
    lifecycle?.assertActive();
    if (!conversationId || deletedConversationIds.has(conversationId)) {
      return;
    }
    if (get().hydrationStatus === "hydrating") {
      await waitForHydration();
      lifecycle?.assertActive();
    }
    const currentStatus =
      get().messageLoadStatusByConversationId[conversationId] ?? "idle";
    if (currentStatus === "ready") {
      await hydrateNativeMessageImages(get().getConversationMessages(conversationId), lifecycle);
      return;
    }
    const existingPromise =
      messageLoadPromisesByConversationId.get(conversationId);
    if (existingPromise) {
      await existingPromise;
      lifecycle?.assertActive();
      return;
    }
    const stateBeforeLoad = get();
    const existingMessages =
      stateBeforeLoad.messagesByConversationId[conversationId] ??
      stateBeforeLoad.messages.filter(
        (message) => message.conversation_id === conversationId,
      );
    const knownMessageCount =
      stateBeforeLoad.conversations.find(
        (conversation) => conversation.id === conversationId,
      )?.message_count ?? existingMessages.length;
    if (knownMessageCount === 0) {
      markConversationMessagesReady(conversationId);
      return;
    }
    // Recovery copies alone are not a loaded SQLite transcript. Read the
    // durable rows before deciding whether their content is already saved.
    if (existingMessages.length > 0 && existingMessages.length >= knownMessageCount &&
        existingMessages.every(message => message.persistence_state === undefined)) {
      markConversationMessagesReady(conversationId);
      await hydrateNativeMessageImages(existingMessages, lifecycle);
      return;
    }

    const loadPromise = (async () => {
      set((state) => ({
        messageLoadStatusByConversationId: {
          ...state.messageLoadStatusByConversationId,
          [conversationId]: "loading" as const,
        },
      }));

      if (!chatPersistenceAdapters.isTauriAvailable()) {
        markConversationMessagesReady(conversationId);
        return;
      }

      try {
        const loadedMessages = await loadConversationMessages(
          chatPersistenceAdapters,
          {
            conversationId,
            conversations: get().conversations,
          },
        );
        lifecycle?.assertActive();
        if (deletedConversationIds.has(conversationId)) {
          return;
        }
        await replaceLoadedConversationMessages(
          conversationId,
          loadedMessages,
        );
        await hydrateNativeMessageImages(get().getConversationMessages(conversationId), lifecycle);
      } catch (error) {
        if (lifecycle && !lifecycle.isActive()) throw error;
        if (deletedConversationIds.has(conversationId)) return;
        set((state) => ({
          messageLoadStatusByConversationId: {
            ...state.messageLoadStatusByConversationId,
            [conversationId]: "error" as const,
          },
          lastError: toServiceError(error).message,
        }));
        throw error;
      } finally {
        set((state) => {
          if (state.messageLoadStatusByConversationId[conversationId] !== "loading") return state;
          const statuses = { ...state.messageLoadStatusByConversationId };
          if (deletedConversationIds.has(conversationId)) delete statuses[conversationId];
          else statuses[conversationId] = "idle";
          return { messageLoadStatusByConversationId: statuses };
        });
      }
    })();

    messageLoadPromisesByConversationId.set(conversationId, loadPromise);
    try {
      await loadPromise;
      lifecycle?.assertActive();
    } finally {
      messageLoadPromisesByConversationId.delete(conversationId);
    }
  };

  const hydrateConversationCitationsIfAvailable = async (
    conversationId: string,
  ): Promise<void> => {
    const hydrate =
      useCitationsStore.getState().hydrateConversationCitations;
    if (typeof hydrate === "function") {
      await hydrate(conversationId);
    }
  };

  const clearConversationCitationsIfAvailable = (
    conversationId: string,
  ): void => {
    const clear =
      useCitationsStore.getState().clearConversationCitations;
    if (typeof clear === "function") {
      clear(conversationId);
    }
  };

  const clearConversationCitationsBulkIfAvailable = (
    conversationIds: string[],
  ): void => {
    const clearBulk =
      useCitationsStore.getState().clearConversationCitationsBulk;
    if (typeof clearBulk === "function") {
      clearBulk(conversationIds);
    }
  };

  const buildSendError = (message: string): Error => new Error(message);

  const hasUnsavedAssistantResponse = (conversationId: string): boolean =>
    get()
      .getConversationMessages(conversationId)
      .some(
        (message) =>
          message.role === "assistant" &&
          (message.persistence_state === "failed" ||
            message.persistence_state === "retrying"),
      );

  const assertConversationRuntimeAvailableForSend = (conversationId: string) =>
    turnRuntime.assertCanSend(conversationId, {
      available: get().conversations.some(conversation => conversation.id === conversationId),
      hasUnsavedResponse: hasUnsavedAssistantResponse(conversationId),
    });

  const setConversationRuntime = turnRuntime.set;

  const markAssistantPersistenceFailure = (params: {
    assistantMessage: ChatMessage;
    message: string;
    sessionId?: string | null;
    turnId?: string | null;
    providerAdmission?: import("../services/ipc/chatAdmission").ProviderAdmission;
  }): string => {
    const failedAssistant: ChatMessage = {
      ...params.assistantMessage,
      persistence_state: "failed",
      persistence_error: params.message,
    };
    // A retry without dispatch authority can retain its existing copy only.
    let recoverySaved = false;
    try {
      if (params.providerAdmission) {
        responseCopyAdmission(failedAssistant.id, params.providerAdmission);
        recoverySaved = saveUnsavedAssistantResponseToStorage(failedAssistant);
      } else {
        recoverySaved = readUnsavedAssistantResponsesFromStorage().some(message => message.id === failedAssistant.id);
      }
    } catch { /* Preserve original recovery data and report the failed write. */ }
    const displayedMessage = recoverySaved
      ? params.message
      : `${params.message} Macro could not create a local recovery copy. Copy the response before closing the app.`;

    get().updateMessageFields(params.assistantMessage.id, {
      persistence_state: "failed",
      persistence_error: displayedMessage,
    });
    setConversationRuntime(
      params.assistantMessage.conversation_id,
      {
        phase: "error",
        sessionId: params.sessionId ?? null,
        turnId: params.turnId ?? params.assistantMessage.turn_id ?? null,
        assistantMessageId: params.assistantMessage.id,
        abortController: null,
        lastError: displayedMessage,
        lastErrorOrigin: "macro",
        lastErrorDisplayTarget: "composer",
      },
      { globalLastError: displayedMessage },
    );
    return displayedMessage;
  };

  const clearAssistantPersistenceError = (
    conversationId: string,
    messageId: string,
  ): void => {
    const runtime = getConversationRuntimeSnapshot(
      get().conversationRuntimeById,
      conversationId,
    );
    if (
      runtime.phase === "error" &&
      runtime.assistantMessageId === messageId &&
      runtime.lastErrorOrigin === "macro"
    ) {
      setConversationRuntime(
        conversationId,
        null,
        get().lastError === runtime.lastError
          ? { globalLastError: null }
          : undefined,
      );
    }
  };

  const standaloneTaskLaunchSteps: StandaloneTaskLaunchStep[] = [
    "preparing_task",
    "creating_name",
    "creating_workspace",
    "preparing_project",
    "starting_agent",
  ];

  const beginStandaloneTaskLaunch = (params: {
    conversationId: string;
    taskId: string;
    userMessageId: string;
    sessionId: string;
  }) => {
    set((state) => ({
      standaloneTaskLaunchByConversationId: {
        ...state.standaloneTaskLaunchByConversationId,
        [params.conversationId]: {
          ...params,
          activeStep: "preparing_task",
          completedSteps: [],
          status: "running",
          error: null,
          canRetry: false,
        },
      },
    }));
  };

  const setStandaloneTaskLaunchStep = (
    conversationId: string,
    sessionId: string,
    activeStep: StandaloneTaskLaunchStep,
  ) => {
    set((state) => {
      const current = state.standaloneTaskLaunchByConversationId[conversationId];
      if (!current || current.sessionId !== sessionId) return state;
      const activeIndex = standaloneTaskLaunchSteps.indexOf(activeStep);
      return {
        standaloneTaskLaunchByConversationId: {
          ...state.standaloneTaskLaunchByConversationId,
          [conversationId]: {
            ...current,
            activeStep,
            completedSteps: standaloneTaskLaunchSteps.slice(0, activeIndex),
            status: "running",
            error: null,
            canRetry: false,
          },
        },
      };
    });
  };

  const completeStandaloneTaskLaunch = (
    conversationId: string,
    sessionId: string,
  ) => {
    set((state) => {
      const current = state.standaloneTaskLaunchByConversationId[conversationId];
      if (!current || current.sessionId !== sessionId) return state;
      return {
        standaloneTaskLaunchByConversationId: {
          ...state.standaloneTaskLaunchByConversationId,
          [conversationId]: {
            ...current,
            activeStep: "starting_agent",
            completedSteps: [...standaloneTaskLaunchSteps],
            status: "completed",
            error: null,
            canRetry: false,
          },
        },
      };
    });
  };

  const failStandaloneTaskLaunch = (params: {
    conversationId: string;
    sessionId: string;
    error: string;
    canRetry: boolean;
  }) => {
    set((state) => {
      const current = state.standaloneTaskLaunchByConversationId[params.conversationId];
      if (!current || current.sessionId !== params.sessionId) return state;
      return {
        standaloneTaskLaunchByConversationId: {
          ...state.standaloneTaskLaunchByConversationId,
          [params.conversationId]: {
            ...current,
            status: "error",
            error: params.error,
            canRetry: params.canRetry,
          },
        },
      };
    });
  };

  const updateConversationRuntimeIfSessionMatches = turnRuntime.update;

  const getLiveContextDiagnosticsRefreshState = (
    conversationId: string,
  ): LiveContextDiagnosticsRefreshState => {
    const existing = liveContextDiagnosticsRefreshByConversationId.get(conversationId);
    if (existing) {
      return existing;
    }
    const created: LiveContextDiagnosticsRefreshState = {
      timeoutId: null,
      inFlight: false,
      pending: false,
      lastStartedAt: 0,
    };
    liveContextDiagnosticsRefreshByConversationId.set(conversationId, created);
    return created;
  };

  const cancelLiveContextDiagnosticsRefreshSchedule = (conversationId: string) => {
    const refreshState = liveContextDiagnosticsRefreshByConversationId.get(conversationId);
    if (!refreshState) {
      return;
    }
    if (refreshState.timeoutId !== null) {
      clearTimeout(refreshState.timeoutId);
      refreshState.timeoutId = null;
    }
    refreshState.pending = false;
    liveContextDiagnosticsRefreshByConversationId.delete(conversationId);
  };

  const cancelAllLiveContextDiagnosticsRefreshSchedules = () => {
    for (const refreshState of liveContextDiagnosticsRefreshByConversationId.values()) {
      if (refreshState.timeoutId !== null) {
        clearTimeout(refreshState.timeoutId);
      }
    }
    liveContextDiagnosticsRefreshByConversationId.clear();
  };

  const clearLiveStreamContextEstimate = (conversationId: string) => {
    cancelLiveContextDiagnosticsRefreshSchedule(conversationId);
    set((state) => {
      if (!state.liveStreamContextEstimatesByConversationId[conversationId]) {
        return state;
      }
      const next = { ...state.liveStreamContextEstimatesByConversationId };
      delete next[conversationId];
      return {
        liveStreamContextEstimatesByConversationId: next,
      };
    });
  };

  const stopConversationRuntimeLocally = (conversationId: string) => {
    // Also invalidate admissions that are still preparing before the lazy queue exists.
    queuedAdmissionStops.set(conversationId, Symbol());
    queueRuntime?.pause(conversationId);
    clearConversationSecurityState(conversationId);
    clearLiveStreamContextEstimate(conversationId);
    turnRuntime.stop(conversationId);
  };

  const stopActiveStreamsForCompletedTasks = (
    previousTasks: Pick<ImplementTask, "id" | "status" | "node_id">[],
    nextTasks: Pick<ImplementTask, "id" | "status" | "node_id">[],
  ) => {
    const previousStatusByTaskId = new Map(
      previousTasks.map((task) => [task.id, task.status]),
    );
    const completedTaskIds = new Set(
      nextTasks
        .filter(
          (task) =>
            task.status === "Completed" &&
            previousStatusByTaskId.get(task.id) !== "Completed",
        )
        .map((task) => task.id),
    );

    if (completedTaskIds.size === 0) {
      return;
    }

    get().conversations.forEach((conversation) => {
      if (
        conversation.scope_mode === "Implement" &&
        conversation.task_id &&
        completedTaskIds.has(resolveTaskReference(nextTasks, conversation.task_id)?.id ?? "")
      ) {
        stopConversationRuntimeLocally(conversation.id);
      }
    });
  };

  const reconcileImplementAwaitingResponseTasks = async (lifecycle?: LifecycleContext) => {
    lifecycle?.assertActive();
    const state = get();
    const taskStore = useTaskStore.getState();
    const taskIdsToMark = new Set<string>();

    state.conversations.forEach((conversation) => {
      if (conversation.scope_mode !== "Implement" || !conversation.task_id) {
        return;
      }

      const runtime = getConversationRuntimeSnapshot(
        state.conversationRuntimeById,
        conversation.id,
      );
      if (isConversationRuntimeActive(runtime)) {
        return;
      }

      const activeQuestionnaire = resolveConversationQuestionnaireFromState(
        state,
        conversation.id,
      );
      if (!activeQuestionnaire || activeQuestionnaire.mode !== "pending_reply") {
        return;
      }

      const task = taskStore.getTaskById(conversation.task_id);
      if (!task) {
        return;
      }

      if (task.status !== "InProgress") return;

      taskIdsToMark.add(conversation.task_id);
    });

    for (const taskId of taskIdsToMark) {
      if (awaitingResponseReconciliationTaskIds.has(taskId)) {
        continue;
      }
      awaitingResponseReconciliationTaskIds.add(taskId);
      try {
        if (taskStore.getTaskById(taskId)?.status !== "InProgress") continue;

        await taskStore.markTaskAwaitingResponse(taskId);
        lifecycle?.assertActive();
      } finally {
        awaitingResponseReconciliationTaskIds.delete(taskId);
      }
    }
  };

  const scheduleImplementAwaitingResponseReconciliation = () => {
    if (!demoWorkflowJourney) return;
    const scope = subscriptionScope;
    if (!scope?.isActive()) return;
    if (awaitingResponseReconciliationScheduled) {
      return;
    }

    awaitingResponseReconciliationScheduled = true;
    queueMicrotask(() => {
      if (!scope.isActive()) return;
      awaitingResponseReconciliationScheduled = false;
      void scope.track(reconcileImplementAwaitingResponseTasks(scope)).catch(() => undefined);
    });
  };

  const ensureTaskAwaitingResponseSync = (scope: ReturnType<typeof createLifecycleScope>) => {
    if (taskAwaitingResponseSyncUnsubscribe) {
      return;
    }

    taskAwaitingResponseSyncUnsubscribe = useTaskStore.subscribe(
      (nextState, previousState) => {
        if (!scope.isActive()) return;
        if (nextState.tasks === previousState.tasks) {
          return;
        }

        stopActiveStreamsForCompletedTasks(
          previousState.tasks,
          nextState.tasks,
        );
        scheduleImplementAwaitingResponseReconciliation();
      },
    );
  };

  const assertImplementTaskReadyForSend = async (
    taskId: string,
    pilotActionToken?: symbol,
    beforeEffect?: () => Promise<void>,
  ): Promise<ImplementTask> => {
    const taskStore = useTaskStore.getState();
    const task = taskStore.getTaskById(taskId);
    const isPlanFinalizationTask = isPlanFinalizationTaskSource(task?.task_source);
    const activeMergeWorkflow =
      typeof taskStore.getMergeWorkflowRuntime === "function"
        ? taskStore.getMergeWorkflowRuntime(taskId)
        : null;

    if (!task) {
      throw buildSendError(`Unknown task: ${taskId}`);
    }

    if (task.draft) {
      return task;
    }

    if (task.status === "Pending" && !activeMergeWorkflow) {
      if (pilotActionToken) {
        await taskStore.startTask(taskId, {
          pilotActionToken,
          beforeEffect,
        });
      } else {
        await taskStore.startTask(taskId);
      }
    } else if (
      (task.status === "AwaitingResponse" || task.status === "Failed") &&
      !activeMergeWorkflow
    ) {
      if (pilotActionToken) {
        await taskStore.retryTask(taskId, {
          pilotActionToken,
          beforeEffect,
        });
      } else {
        await taskStore.retryTask(taskId);
      }
    }

    const refreshedTask = useTaskStore.getState().getTaskById(taskId);
    if (!refreshedTask) {
      throw buildSendError(`Unknown task: ${taskId}`);
    }

    if (refreshedTask.draft) {
      throw buildSendError(
        useTaskStore.getState().lastError ||
          "Task is still in draft mode and cannot receive messages yet.",
      );
    }

    if (activeMergeWorkflow) {
      if (refreshedTask.status === "Completed") {
        throw buildSendError(
          useTaskStore.getState().lastError ||
            `Task ${taskId} is already completed.`,
        );
      }
      return refreshedTask;
    }

    if (
      !isPlanFinalizationTask &&
      refreshedTask.status !== "InProgress" &&
      refreshedTask.status !== "InReview"
    ) {
      throw buildSendError(
        useTaskStore.getState().lastError ||
          `Task ${taskId} is not ready to receive a message (current status: ${refreshedTask.status}).`,
      );
    }

    if (
      isPlanFinalizationTask &&
      !canPlanFinalizationTaskReceiveMessages(refreshedTask.status)
    ) {
      throw buildSendError(
        useTaskStore.getState().lastError ||
        `Task ${taskId} is already completed.`,
      );
    }

    return refreshedTask;
  };

  const ensureProviderSelectionSync = (scope: ReturnType<typeof createLifecycleScope>) => {
    if (providerSelectionUnsubscribe) return;

    providerSelectionUnsubscribe = useProviderStore.subscribe(
      (nextState, previousState) => {
        if (!scope.isActive()) return;
        if (!aiSelectionsLoaded) return;

        const providerChanged =
          nextState.selectedProviderId !== previousState.selectedProviderId;
        const modelChanged =
          nextState.selectedModelId !== previousState.selectedModelId;
        const reasoningChanged =
          nextState.selectedReasoningEffort !==
          previousState.selectedReasoningEffort;
        if (!providerChanged && !modelChanged && !reasoningChanged) {
          return;
        }

        const appState = useAppStore.getState();
        const selectedConversationId = get().selectedConversationId;

        if (
          providerChanged &&
          nextState.selectedProviderId &&
          !nextState.selectedModelId
        ) {
          void scope.track(runAiSelectionRestore({
            lifecycle: scope,
            mode: appState.mode,
            conversationId: selectedConversationId,
            preferredProviderId: nextState.selectedProviderId,
            activeContextKey: get().activeContextKey,
            shouldShowResolving: true,
          })).catch(() => undefined);
          return;
        }

        if (suppressedSelectionPersistenceCount > 0) {
          return;
        }

        if (!nextState.selectedProviderId || !nextState.selectedModelId) {
          return;
        }

        persistSelectionForContext(appState.mode, selectedConversationId);
        if ((providerChanged || modelChanged) && selectedConversationId) {
          void scope.track(maybeCompactConversationAfterModelSwitch({
            conversationId: selectedConversationId,
            previousProviderId: previousState.selectedProviderId,
            previousModelId: previousState.selectedModelId,
            nextProviderId: nextState.selectedProviderId,
            nextModelId: nextState.selectedModelId,
          })).catch(() => undefined);
        }
      },
    );
  };

  const ensureContextSelectionSync = (scope: ReturnType<typeof createLifecycleScope>) => {
    if (contextSelectionUnsubscribe) return;

    if (!demoWorkflowJourney) scope.own(useArchitectLibraryStore.subscribe((next, previous) => {
      if (scope.isActive() && useAppStore.getState().mode === "Architect" &&
          next.draft?.id !== previous.draft?.id) {
        if (previous.draft?.conversationId) stopConversationRuntimeLocally(previous.draft.conversationId);
        beginArchitectPlanSwitchSelection();
        void scope.track(get().ensureConversationForCurrentMode(scope)).catch(() => undefined);
      }
    }));
    contextSelectionUnsubscribe = useAppStore.subscribe(
      (nextState, previousState) => {
        if (!scope.isActive()) return;
        if (!demoWorkflowJourney && previousState.mode === "Architect" && nextState.mode !== "Architect") {
          const id = useArchitectLibraryStore.getState().draft?.conversationId;
          if (id) stopConversationRuntimeLocally(id);
        }
        const nextContextKey = buildChatContextKey(nextState);
        const previousContextKey = buildChatContextKey(previousState);
        if (nextContextKey === previousContextKey) {
          return;
        }

        const nextArchitectBranch =
          nextState.mode === "Architect"
            ? resolveTargetBranch(nextState.activePlanContext?.targetBranch)
            : null;
        const previousArchitectBranch =
          previousState.mode === "Architect"
            ? resolveTargetBranch(previousState.activePlanContext?.targetBranch)
            : null;
        const shouldBeginArchitectPlanSwitch =
          nextState.mode === "Architect" &&
          (previousState.mode !== "Architect" ||
            nextState.activeArchitectPlanId !==
              previousState.activeArchitectPlanId ||
            nextArchitectBranch !== previousArchitectBranch);

        if (aiSelectionsLoaded) {
          const previousConversationId =
            get().selectedConversationIdsByMode[previousState.mode] ??
            get().selectedConversationId;
          if (previousConversationId) {
            persistSelectionForContext(
              previousState.mode,
              previousConversationId,
            );
          }
        }

        if (shouldBeginArchitectPlanSwitch) {
          beginArchitectPlanSwitchSelection({
            requestId: nextState.architectPlanSwitch.requestId,
          });
        }

        void scope.track(get().ensureConversationForCurrentMode(scope)).catch(() => undefined);
      },
    );
  };

  const stopSubscriptions = () => {
    const retired = subscriptionScope;
    set({ liveStreamContextEstimatesByConversationId: {} });
    const imageRetirement = resetNativeImageHydration();
    const archiveRetirement = retireArchiveReaders();
    if (!retired) {
      subscriptionRetirement = Promise.all([subscriptionRetirement, imageRetirement, archiveRetirement]).then(() => undefined);
      return;
    }
    subscriptionScope = null;
    providerSelectionUnsubscribe = null;
    contextSelectionUnsubscribe = null;
    taskAwaitingResponseSyncUnsubscribe = null;
    archiveUnsubscribe = null;
    awaitingResponseReconciliationScheduled = false;
    // Invalidate request guards before any disposer can trigger a callback.
    conversationResolutionGeneration += 1;
    architectTurns.clear();
    architectConversationRecoveryContexts.clear();
    if (retired) {
      try { retired.stop(); } catch (error) { subscriptionCleanupFailures.push(error); }
      finally {
        const queueRetirement = queueRuntime?.retire();
        const questionnaireRetirement = retireQuestionnaireDraftWriter();
        const composerRetirement = retireComposerDraftWriter();
        queueRuntimeEpoch += 1;
        queueRuntime = undefined;
        queueRuntimeLoading = undefined;
        subscriptionRetirement = Promise.all([subscriptionRetirement, imageRetirement, archiveRetirement, retired.drain(), queueRetirement, questionnaireRetirement, composerRetirement])
          .then(() => retireChatBrowser());
      }
    }
  };

  const startSubscriptions = (lifecycle?: LifecycleContext): (() => void) => {
    lifecycle?.assertActive();
    if (subscriptionScope?.isActive()) {
      const existing = subscriptionScope;
      return () => { if (subscriptionScope === existing) stopSubscriptions(); };
    }
    const scope = createLifecycleScope();
    activateQuestionnaireDraftWriter();
    activateComposerDraftWriter();
    subscriptionScope = scope;
    const stop = () => { if (subscriptionScope === scope) stopSubscriptions(); };
    lifecycle?.signal.addEventListener("abort", stop, { once: true });
    scope.own(() => lifecycle?.signal.removeEventListener("abort", stop));
    try {
      ensureProviderSelectionSync(scope);
      if (providerSelectionUnsubscribe) scope.own(providerSelectionUnsubscribe);
      ensureContextSelectionSync(scope);
      if (contextSelectionUnsubscribe) scope.own(contextSelectionUnsubscribe);
      ensureTaskAwaitingResponseSync(scope);
      if (taskAwaitingResponseSyncUnsubscribe) scope.own(taskAwaitingResponseSyncUnsubscribe);
      archiveUnsubscribe = useConversationArchiveStore.subscribe((next, previous) => {
        if (!scope.isActive()) return;
        for (const conversationId of next.archivedConversationIds) {
          if (!previous.archivedConversationIds.has(conversationId)) {
            get().stopConversationStream(conversationId);
            queueRuntime?.pause(conversationId);
          }
        }
      });
      scope.own(archiveUnsubscribe);
      return stop;
    } catch (error) {
      try { stop(); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Failed to start Chat subscriptions.");
      }
      throw error;
    }
  };

  const truncateContextText = (value: string, maxChars: number): string => {
    if (value.length <= maxChars) return value;
    const marker = "\n\n[... compacted for summary budget ...]\n\n";
    const tailChars = Math.min(600, Math.max(120, Math.floor(maxChars * 0.25)));
    const headChars = Math.max(0, maxChars - marker.length - tailChars);
    return `${value.slice(0, headChars)}${marker}${value.slice(-tailChars)}`;
  };

  const getToolDefinitionsForIds = (
    toolIds: string[],
    frozenMcpTools?: readonly MCPTool[],
  ) => {
    const allowedIdSet = new Set(toolIds);
    const macroDefinitions = MACRO_TOOL_REGISTRY.filter((entry) => allowedIdSet.has(entry.id));
    const availableMcpTools = frozenMcpTools ?? useToolsStore.getState().getEnabledMCPTools();
    const discoverMcpTools = shouldDiscoverMcpTools(allowedIdSet, availableMcpTools);
    const mcpDefinitions: MacroToolRegistryEntry[] = (
      discoverMcpTools ? [] : availableMcpTools
    )
      .filter((tool) => allowedIdSet.has(tool.id))
      .map((tool) => ({
        id: tool.id,
        description: tool.description || `MCP tool ${tool.name} from ${tool.serverId}`,
        parameters: (tool.inputSchema as MacroToolRegistryEntry["parameters"]) ?? {
          type: "object",
          properties: {},
        },
      }));
    return [...macroDefinitions, ...mcpDefinitions, ...(discoverMcpTools ? MCP_DISCOVERY_DEFINITIONS : [])];
  };

  const getSelectedModelContext = (
    providerId: string,
    modelId: string,
    providerType: string,
  ): {
    limits: ReturnType<typeof resolveModelContextLimits>;
    footprintFields: ContextLimitFootprintFields;
  } => {
    const providerState = useProviderStore.getState();
    const selectedModel = (
      providerState.modelsByProvider[providerId] || []
    ).find((model) => model.id === modelId);
    const limits = resolveModelContextLimits({
      providerType,
      providerId,
      baseUrl: providerState.providerConfigs.find(
        (provider) => provider.id === providerId,
      )?.baseUrl,
      modelId,
      modelContextWindowTokens: selectedModel?.contextWindowTokens,
      inputLimitTokens: selectedModel?.inputLimitTokens,
      outputLimitTokens: selectedModel?.outputLimitTokens,
      contextWindowSource: selectedModel?.contextWindowSource,
      contextLimitsUpdatedAt: selectedModel?.contextLimitsUpdatedAt,
    });
    return {
      limits,
      footprintFields: contextLimitsToFootprintFields(limits),
    };
  };

  const getSelectedModelContextWindowTokens = (
    providerId: string,
    modelId: string,
    providerType: string,
  ): number =>
    getSelectedModelContext(providerId, modelId, providerType)
      .footprintFields.modelContextWindowTokens;

  const parseCompactionJson = <T,>(
    value: string | null | undefined,
    fallback: T,
  ): T => {
    if (!value) return fallback;
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  };

  const normalizeContextFootprintReason = (
    value: string | null | undefined,
  ): ContextFootprintReason | null => {
    switch (value) {
      case "below_threshold":
      case "total_context_ratio":
      case "hidden_context_ratio":
      case "tool_turn_count":
      case "post_compaction_overflow":
      case "hard_stop_ratio":
      case "model_window_shrank":
      case "manual_compaction_required":
        return value;
      default:
        return null;
    }
  };

  const normalizeContextCompactionKind = (
    value: string | null | undefined,
  ): ContextCompactionKind | undefined => {
    switch (value) {
      case "background":
      case "blocking":
      case "model_switch":
      case "overflow_recovery":
      case "safety_prestream":
      case "stream_overflow":
      case "manual":
        return value;
      default:
        return undefined;
    }
  };

  const normalizeCompactionPass = (
    value: string | null | undefined,
  ): CompactionPass => {
    switch (value) {
      case "forced":
      case "ultra":
        return value;
      default:
        return "normal";
    }
  };

  const normalizeCompactionSummarySource = (
    value: string | null | undefined,
  ): CompactionSummarySource | undefined => {
    switch (value) {
      case "model":
      case "fallback":
        return value;
      default:
        return undefined;
    }
  };

  const normalizeCheckpointHealth = (
    value: string | null | undefined,
  ): ConversationCompactionState["checkpointHealth"] | undefined => {
    switch (value) {
      case "ok":
      case "degraded":
      case "fallback":
        return value;
      default:
        return undefined;
    }
  };

  const normalizeCompactionTrigger = (
    value: string | null | undefined,
  ): ConversationCompactionState["lastTrigger"] | undefined => {
    switch (value) {
      case "manual":
      case "model_switch":
      case "safety_prestream":
      case "stream_overflow":
        return value;
      default:
        return undefined;
    }
  };

  const normalizeSummaryFormatVersion = (
    value: number | null | undefined,
  ): number => (
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.trunc(value)
      : 1
  );

  const getLastConversationMessageId = (conversationId: string): string | null =>
    getOrderedConversationMessages(conversationId).at(-1)?.id ?? null;

  const compactionRuntime = createChatCompactionRuntime({
    getState: get,
    setState: (updater) => {
      set((state) => updater(state));
    },
    getLastConversationMessageId,
  });
  const {
    setConversationCompactionStatus,
    publishPersistedCompactionStatusIfIdle,
    completeLatestSessionCompactionEvent,
    clearLatestRunningSessionCompactionEvent,
    markConversationCompactionStarted,
  } = compactionRuntime;

  const mapDbCompactionStateToState = (
    record: tauriIpc.DbConversationCompactionState,
  ): ConversationCompactionState => ({
    conversationId: record.conversation_id,
    upToMessageId: record.up_to_message_id,
    summaryText: record.summary_text,
    toolDigest: parseCompactionJson(record.tool_digest_json, []),
    usedSourcePassageIds: parseCompactionJson(
      record.used_source_passage_ids_json,
      [],
    ),
    interestingSourcePassageIds: parseCompactionJson(
      record.interesting_source_passage_ids_json,
      [],
    ),
    estimatedTokensBefore: record.estimated_tokens_before,
    estimatedTokensAfter: record.estimated_tokens_after,
    fingerprint: record.fingerprint,
    version: record.version,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
    prunedToolContextMessageIds: parseCompactionJson(
      record.pruned_tool_context_message_ids_json,
      [],
    ),
    reservedTokens: record.reserved_tokens ?? 0,
    footprintBefore: parseCompactionJson(
      record.footprint_before_json,
      undefined as ContextFootprint | undefined,
    ),
    footprintAfter: parseCompactionJson(
      record.footprint_after_json,
      undefined as ContextFootprint | undefined,
    ),
    degradedReason: normalizeContextFootprintReason(record.degraded_reason),
    compactionKind: normalizeContextCompactionKind(record.compaction_kind),
    compactionPass: normalizeCompactionPass(record.compaction_pass),
    summaryFormatVersion: normalizeSummaryFormatVersion(
      record.summary_format_version,
    ),
    summarySource: normalizeCompactionSummarySource(record.summary_source),
    policyVersion:
      typeof record.policy_version === "number" ? record.policy_version : undefined,
    fingerprintInputsJson: record.fingerprint_inputs_json ?? undefined,
    sourceHashesJson: record.source_hashes_json ?? undefined,
    modelContextWindowTokens:
      typeof record.model_context_window_tokens === "number"
        ? record.model_context_window_tokens
        : undefined,
    providerId: record.provider_id ?? undefined,
    modelId: record.model_id ?? undefined,
    checkpointHealth: normalizeCheckpointHealth(record.checkpoint_health),
    lastTrigger: normalizeCompactionTrigger(record.last_trigger),
  });

  const getConversationCompactionState = async (
    conversationId: string,
    lifecycle?: LifecycleContext,
  ): Promise<ConversationCompactionState | null> => {
    lifecycle?.assertActive();
    if (conversationCompactionStateCache.has(conversationId)) {
      const cachedState =
        conversationCompactionStateCache.get(conversationId) ?? null;
      publishPersistedCompactionStatusIfIdle(conversationId, cachedState);
      return cachedState;
    }

    if (!tauriIpc.isTauriAvailable()) {
      conversationCompactionStateCache.set(conversationId, null);
      return null;
    }
    if (typeof tauriIpc.dbGetConversationCompactionState !== "function") {
      conversationCompactionStateCache.set(conversationId, null);
      return null;
    }

    try {
      const record =
        await tauriIpc.dbGetConversationCompactionState(conversationId);
      lifecycle?.assertActive();
      const state = record ? mapDbCompactionStateToState(record) : null;
      conversationCompactionStateCache.set(conversationId, state);
      publishPersistedCompactionStatusIfIdle(conversationId, state);
      return state;
    } catch (error) {
      lifecycle?.assertActive();
      console.error("Failed to load conversation compaction state:", error);
      conversationCompactionStateCache.set(conversationId, null);
      return null;
    }
  };

  const getCompactionFinalizationInput = (conversationId: string) => {
    if (!conversationCompactionStateCache.has(conversationId)) {
      throw buildSendError("Compaction state is unavailable for finalization.");
    }
    const checkpoint = conversationCompactionStateCache.get(conversationId);
    return checkpoint ? buildConversationCompactionInput(checkpoint) : null;
  };

  const buildConversationCompactionInput = (state: ConversationCompactionState): tauriIpc.DbUpsertConversationCompactionStateInput => ({
        conversation_id: state.conversationId,
        up_to_message_id: state.upToMessageId,
        summary_text: state.summaryText,
        tool_digest_json: JSON.stringify(state.toolDigest),
        used_source_passage_ids_json: JSON.stringify(
          state.usedSourcePassageIds,
        ),
        interesting_source_passage_ids_json: JSON.stringify(
          state.interestingSourcePassageIds,
        ),
        estimated_tokens_before: state.estimatedTokensBefore,
        estimated_tokens_after: state.estimatedTokensAfter,
        fingerprint: state.fingerprint,
        version: state.version,
        pruned_tool_context_message_ids_json: JSON.stringify(
          state.prunedToolContextMessageIds ?? [],
        ),
        reserved_tokens: state.reservedTokens ?? null,
        footprint_before_json: state.footprintBefore
          ? JSON.stringify(state.footprintBefore)
          : null,
        footprint_after_json: state.footprintAfter
          ? JSON.stringify(state.footprintAfter)
          : null,
        degraded_reason: state.degradedReason ?? null,
        compaction_kind: state.compactionKind ?? null,
        compaction_pass: state.compactionPass ?? 'normal',
        summary_format_version: state.summaryFormatVersion ?? 1,
        summary_source: state.summarySource ?? null,
        policy_version: state.policyVersion ?? null,
        fingerprint_inputs_json: state.fingerprintInputsJson ?? null,
        source_hashes_json: state.sourceHashesJson ?? null,
        model_context_window_tokens: state.modelContextWindowTokens ?? null,
        provider_id: state.providerId ?? null,
        model_id: state.modelId ?? null,
        checkpoint_health: state.checkpointHealth ?? null,
        last_trigger: state.lastTrigger ?? null,
      });

  const persistConversationCompactionState = async (
    state: ConversationCompactionState | null,
  ): Promise<void> => {
    if (!state?.conversationId) {
      return;
    }

    conversationCompactionStateCache.set(state.conversationId, state);
    setConversationCompactionStatus(
      state.conversationId,
      resolveCompactionStatusFromState(state),
    );
    if (!tauriIpc.isTauriAvailable()) {
      return;
    }
    if (typeof tauriIpc.dbUpsertConversationCompactionState !== "function") {
      return;
    }

    try {
      await tauriIpc.dbUpsertConversationCompactionState(buildConversationCompactionInput(state));
    } catch (error) {
      console.error("Failed to persist conversation compaction state:", error);
    }
  };

  const deleteConversationCompactionState = async (
    conversationId: string,
  ): Promise<void> => {
    conversationCompactionStateCache.delete(conversationId);
    setConversationCompactionStatus(conversationId, null);
    if (!tauriIpc.isTauriAvailable()) {
      return;
    }
    if (typeof tauriIpc.dbDeleteConversationCompactionState !== "function") {
      return;
    }

    try {
      await tauriIpc.dbDeleteConversationCompactionState(conversationId);
    } catch (error) {
      console.error("Failed to delete conversation compaction state:", error);
    }
  };

  const recordConversationCompactionEvent = async (params: {
    conversationId: string;
    trigger: ConversationCompactionState["lastTrigger"] | ContextCompactionKind;
    providerId?: string | null;
    modelId?: string | null;
    modelContextWindowTokens?: number | null;
    tokensBefore?: number | null;
    tokensAfter?: number | null;
    status: "success" | "failed" | "blocked" | "degraded" | "skipped";
    errorCode?: string | null;
    reason?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> => {
    if (!tauriIpc.isTauriAvailable()) return;
    if (typeof tauriIpc.dbInsertConversationCompactionEvent !== "function") return;

    try {
      await tauriIpc.dbInsertConversationCompactionEvent({
        conversation_id: params.conversationId,
        trigger: params.trigger ?? "unknown",
        provider_id: params.providerId ?? null,
        model_id: params.modelId ?? null,
        model_context_window_tokens: params.modelContextWindowTokens ?? null,
        tokens_before: params.tokensBefore ?? null,
        tokens_after: params.tokensAfter ?? null,
        status: params.status,
        error_code: params.errorCode ?? null,
        reason: params.reason ?? null,
        metadata_json: params.metadata ? JSON.stringify(params.metadata) : null,
      });
    } catch (error) {
      devLogger.info(
        `Failed to record compaction event for conversation=${params.conversationId}: ${toServiceError(error).message}`,
      );
    }
  };

  const prepareCompactionSummaryMessages = (
    input: SummaryGenerationInput,
    options: Partial<CompactionSummaryAttemptOptions> = {},
  ): StreamMessage[] => {
    const compactedTranscript = input.compactableMessages
      .slice(-(options.compactableMessageLimit ?? input.compactableMessages.length))
      .map((message) => {
        const content =
          message.role === "assistant"
            ? sanitizeAssistantContentForModel(message.content)
            : message.content;
        return `${message.role.toUpperCase()} [${message.id}]\n${
          truncateContextText(
            content.trim() || "[empty]",
            options.compactableCharsPerMessage ?? 2400,
          )
        }`;
      })
      .join("\n\n---\n\n");

    const retainedContext = input.retainedMessages
      .filter(
        (message) => message.role === "user" || message.role === "assistant",
      )
      .slice(-(options.retainedMessageLimit ?? 6))
      .map((message) => {
        const content =
          message.role === "assistant"
            ? sanitizeAssistantContentForModel(message.content)
            : message.content;
        return `${message.role.toUpperCase()} [${message.id}]\n${
          truncateContextText(content.trim() || "[empty]", 3200)
        }`;
      })
      .join("\n\n---\n\n");

    const toolDigest = input.toolDigest
      .slice(0, options.toolDigestLimit ?? input.toolDigest.length)
      .map(
        (entry) =>
          `- kind=${entry.kind}; tool=${entry.tool_name}; target=${entry.target}; evidence=${entry.evidence_excerpt}`,
      )
      .join("\n");

    const usedPassages = input.usedSourcePassages
      .slice(0, options.sourceLimit ?? input.usedSourcePassages.length)
      .map(
        (citation) =>
          `- ${citation.title}${citation.source ? ` (${citation.source})` : ""}: ${citation.snippet || ""}`,
      )
      .join("\n");

    const interestingPassages = input.interestingSourcePassages
      .slice(0, options.sourceLimit ?? input.interestingSourcePassages.length)
      .map(
        (citation) =>
          `- ${citation.title}${citation.source ? ` (${citation.source})` : ""}: ${citation.snippet || ""}`,
      )
      .join("\n");

    return [
      {
        role: "system",
        content: COMPACTION_SUMMARY_SYSTEM_PROMPT,
      },
      {
        role: "user",
        content: [
          "Older transcript to compact:",
          compactedTranscript || "[none]",
          retainedContext ? `Recent retained context:\n${retainedContext}` : "",
          toolDigest ? `Deterministic tool facts:\n${toolDigest}` : "",
          usedPassages ? `Used source passages:\n${usedPassages}` : "",
          interestingPassages
            ? `Interesting source passages:\n${interestingPassages}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    ];
  };

  const asNonEmptyStringArray = (value: unknown): string[] =>
    Array.isArray(value)
      ? value
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter((item) => item.length > 0)
      : [];

  const formatSummaryListSection = (
    title: string,
    items: string[],
  ): string => (items.length > 0
    ? `${title}:\n${items.map((item) => `- ${item}`).join("\n")}`
    : "");

  const formatCompactionSummaryFromModelOutput = (raw: string): string => {
    const parsed = extractJsonObjectFromModelOutput(raw) as {
      currentObjective?: unknown;
      userInstructions?: unknown;
      decisions?: unknown;
      discoveries?: unknown;
      openQuestions?: unknown;
      activeFiles?: unknown;
      toolFacts?: unknown;
      knownErrors?: unknown;
      remainingWork?: unknown;
      summary?: unknown;
    };

    const currentObjective =
      typeof parsed.currentObjective === "string"
        ? parsed.currentObjective.trim()
        : "";
    const summary =
      typeof parsed.summary === "string" ? parsed.summary.trim() : "";
    const userInstructions = asNonEmptyStringArray(parsed.userInstructions);
    const decisions = asNonEmptyStringArray(parsed.decisions);
    const discoveries = asNonEmptyStringArray(parsed.discoveries);
    const openQuestions = asNonEmptyStringArray(parsed.openQuestions);
    const activeFiles = asNonEmptyStringArray(parsed.activeFiles);
    const toolFacts = asNonEmptyStringArray(parsed.toolFacts);
    const knownErrors = asNonEmptyStringArray(parsed.knownErrors);
    const remainingWork = asNonEmptyStringArray(parsed.remainingWork);

    return [
      currentObjective ? `Current objective: ${currentObjective}` : "",
      formatSummaryListSection("User instructions", userInstructions),
      formatSummaryListSection("Decisions made", decisions),
      formatSummaryListSection("Discoveries", discoveries),
      formatSummaryListSection("Open questions", openQuestions),
      formatSummaryListSection("Active files/projects", activeFiles),
      formatSummaryListSection("Tool facts", toolFacts),
      formatSummaryListSection("Known errors / constraints", knownErrors),
      formatSummaryListSection("Remaining work", remainingWork),
      summary ? `Summary:\n${summary}` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
      .trim();
  };

  const generateCompactionSummary = async (
    providerConfig: NonNullable<
      ReturnType<typeof useProviderStore.getState>["providerConfigs"][number]
    >,
    providerId: string,
    modelId: string,
    reasoningEffort: ReasoningEffort | null | undefined,
    input: SummaryGenerationInput,
    conversationId: string,
    providerAdmission: ProviderAdmission,
  ): Promise<string | null> => {
    const modelContextWindowTokens = getSelectedModelContextWindowTokens(
      providerId,
      modelId,
      providerConfig.providerType,
    );
    const usableSummaryBudget = Math.max(
      512,
      Math.floor(modelContextWindowTokens * 0.7),
    );
    const attempts = getCompactionSummaryAttemptPlan(
      input.compactableMessages.length,
    );

    let lastError: unknown = null;
    const lastAttempt = attempts[attempts.length - 1];
    for (const attempt of attempts) {
      const messages = prepareCompactionSummaryMessages(input, attempt);
      const estimatedTokens = estimateSerializedPayloadTokensForProvider({
        messages,
        providerType: providerConfig.providerType,
        providerId,
        baseUrl: providerConfig.baseUrl,
        modelId,
      });
      if (estimatedTokens > usableSummaryBudget && attempt !== lastAttempt) {
        continue;
      }

      try {
        const output = await sendChatNonStreaming({
          conversationId,
          providerAdmission,
          providerId,
          providerType: providerConfig.providerType,
          baseUrl: providerConfig.baseUrl,
          apiKey: providerConfig.apiKey,
          modelId,
          reasoningEffort,
          messages,
          copilotSendTimeoutMs:
            providerConfig.providerType === "copilot"
              ? COPILOT_COMPACTION_SUMMARY_TIMEOUT_MS
              : null,
          onComplete: () => {},
          onError: () => {},
        });
        const summary = formatCompactionSummaryFromModelOutput(output);
        return summary || null;
      } catch (error) {
        if (isChatAdmissionFailure(error)) throw error;
        lastError = error;
        if (!isProviderContextOverflowError(error)) {
          break;
        }
      }
    }

    devLogger.info(
      `Compaction summary generation failed for provider=${providerConfig.providerType}: ${toServiceError(lastError).message}`,
    );
    return null;
  };

  const loadContextBudgetPolicy = async (): Promise<ContextBudgetPolicy> => {
    return {
      auto: true,
      prune: true,
      reservedTokens: null,
    };
  };

  const compactConversationMessages = async (params: {
    providerAdmission: ProviderAdmission;
    conversationId: string;
    providerId: string;
    modelId: string;
    reasoningEffort?: ReasoningEffort | null;
    providerConfig: NonNullable<
      ReturnType<typeof useProviderStore.getState>["providerConfigs"][number]
    >;
    allowedToolIds: string[];
    systemMessage: string;
    preparedMessages: StreamMessage[];
    orderedMessages: ChatMessage[];
    citations: Citation[];
    mode: ContextCompactionKind;
    forceCompaction?: boolean;
    forcePrune?: boolean;
    displayAfterMessageId?: string | null;
    isCurrent?: () => boolean;
    beforeEffect?: () => Promise<void>;
  }) => {
    const assertCurrent = () => {
      if (params.isCurrent && !params.isCurrent()) throw new ChatTurnSupersededError();
    };
    assertCurrent();
    const previousCompactionStatus =
      get().conversationCompactionStatusById[params.conversationId] ?? null;
    let statusBeforeNewCompaction: ConversationCompactionStatus | null = isTransientCompactionStatus(previousCompactionStatus)
      ? null : previousCompactionStatus;
    let ownedCompactionStatus = previousCompactionStatus;
    const restoreCompactionStatus = () => {
      // A superseded request must not clear the activity of its replacement.
      if ((get().conversationCompactionStatusById[params.conversationId] ?? null) !== ownedCompactionStatus) return;
      clearLatestRunningSessionCompactionEvent(params.conversationId, params.mode);
      setConversationCompactionStatus(params.conversationId, statusBeforeNewCompaction);
    };
    const waitForCurrentCompaction = async <T>(pending: Promise<T>): Promise<T> => {
      try {
        return await pending;
      } finally {
        if (params.isCurrent && !params.isCurrent()) restoreCompactionStatus();
        assertCurrent();
      }
    };
    if (params.mode === "safety_prestream") {
      setConversationCompactionStatus(params.conversationId, {
        ...previousCompactionStatus,
        phase: "safety_compacting",
        kind: params.mode,
        // A footprint or reason from an earlier pass would misreport current pressure.
        reason: null,
        footprintAfter: undefined,
        updatedAt: new Date().toISOString(),
      });
      ownedCompactionStatus = get().conversationCompactionStatusById[params.conversationId] ?? null;
    }
    const toolDefinitions = getToolDefinitionsForIds(params.allowedToolIds);
    const currentCompactionState = await waitForCurrentCompaction(getConversationCompactionState(
      params.conversationId,
    ));
    const completionReason = [...params.orderedMessages]
      .reverse()
      .find((message) => message.role === "assistant")
      ?.completion_reason ?? null;
    const persistedCompactionStatus = currentCompactionState
      ? resolveCompactionStatusFromState(currentCompactionState)
      : null;
    if (!previousCompactionStatus || isTransientCompactionStatus(previousCompactionStatus)) {
      statusBeforeNewCompaction = persistedCompactionStatus;
    }
    const liveCompactionStatus =
      get().conversationCompactionStatusById[params.conversationId] ?? null;
    if (
      persistedCompactionStatus
      && isTransientCompactionStatus(liveCompactionStatus)
      && liveCompactionStatus === ownedCompactionStatus
    ) {
      // Keep the persisted summary visible while the transient phase runs.
      setConversationCompactionStatus(params.conversationId, {
        ...persistedCompactionStatus,
        ...liveCompactionStatus,
        phase: liveCompactionStatus.phase,
      });
      ownedCompactionStatus = get().conversationCompactionStatusById[params.conversationId] ?? null;
    }
    const { footprintFields } = getSelectedModelContext(
      params.providerId,
      params.modelId,
      params.providerConfig.providerType,
    );
    const budgetPolicy = await waitForCurrentCompaction(loadContextBudgetPolicy());
    const conversation = get().conversations.find(
      (candidate) => candidate.id === params.conversationId,
    );
    const projectIdentity = conversation?.project_id
      ? `project:${conversation.project_id}`
      : conversation?.group_id
        ? `group:${conversation.group_id}`
        : conversation?.task_id
          ? `task:${conversation.task_id}`
          : `conversation:${params.conversationId}`;
    const preparedMessagesForContext = normalizeMessagesForProviderContext(
      params.providerConfig.providerType,
      params.preparedMessages,
    );
    const countProviderInputItems = shouldCountProviderInputItemsForContext(
      params.providerConfig.providerType,
    );
    const estimateSerializedPayloadTokens = (messages: StreamMessage[]) =>
      estimateSerializedPayloadTokensForProvider({
        messages,
        providerType: params.providerConfig.providerType,
        providerId: params.providerId,
        baseUrl: params.providerConfig.baseUrl,
        modelId: params.modelId,
      });
    let orchestration: Awaited<
      ReturnType<typeof runContextCompactionOrchestration>
    >;
    try {
      orchestration = await waitForCurrentCompaction(runContextCompactionOrchestration({
        boundary: getCompactionBoundaryForMode(params.mode),
        mode: params.mode,
        systemMessage: params.systemMessage,
        preparedMessages: preparedMessagesForContext,
        orderedMessages: params.orderedMessages,
        citations: params.citations,
        toolDefinitions,
        footprintFields,
        previousModelContextWindowTokens:
          currentCompactionState?.modelContextWindowTokens,
        providerId: params.providerId,
        providerType: params.providerConfig.providerType,
        baseUrl: params.providerConfig.baseUrl,
        modelId: params.modelId,
        projectIdentity,
        currentCompactionState,
        budgetPolicy,
        forceCompaction: params.forceCompaction,
        buildForceCompaction: true,
        forcePrune: params.forcePrune,
        estimateSerializedPayloadTokens,
        countProviderInputItems,
        onCompactionStarted: () => {
          assertCurrent();
          markConversationCompactionStarted(
            params.conversationId,
            params.mode,
            statusBeforeNewCompaction,
            params.displayAfterMessageId,
          );
          ownedCompactionStatus = get().conversationCompactionStatusById[params.conversationId] ?? null;
        },
        generateSummary: async (input) => {
          if (params.beforeEffect) await params.beforeEffect();
          assertCurrent();
          return generateCompactionSummary(
            params.providerConfig,
            params.providerId,
            params.modelId,
            params.reasoningEffort,
            input,
            params.conversationId,
            params.providerAdmission,
          );
        },
      }));
    } catch (error) {
      restoreCompactionStatus();
      assertCurrent();
      await waitForCurrentCompaction(recordConversationCompactionEvent({
        conversationId: params.conversationId,
        trigger: getCompactionEventTrigger(params.mode),
        providerId: params.providerId,
        modelId: params.modelId,
        modelContextWindowTokens: footprintFields.modelContextWindowTokens,
        status: "failed",
        errorCode: isProviderContextOverflowError(error)
          ? "context_overflow"
          : "compaction_error",
        reason: toServiceError(error).message,
        metadata: buildCompactionDecisionAuditMetadata({
          providerId: params.providerId,
          providerType: params.providerConfig.providerType,
          modelId: params.modelId,
          trigger: getCompactionEventTrigger(params.mode),
          status: "failed",
          footprintFields,
          budgetPolicy,
          reason: toServiceError(error).message,
          result: "compaction_error",
          completionReason,
        }),
      }));
      throw error;
    }

    if (orchestration.outcome === "blocked") {
      clearLatestRunningSessionCompactionEvent(params.conversationId, params.mode);
      setConversationCompactionStatus(params.conversationId, {
        phase: "too_large",
        updatedAt: new Date().toISOString(),
        reason: orchestration.preflightFootprint.reason,
        kind: params.mode,
        footprintAfter: orchestration.preflightFootprint,
      });
      await waitForCurrentCompaction(recordConversationCompactionEvent({
        conversationId: params.conversationId,
        trigger: getCompactionEventTrigger(params.mode),
        providerId: params.providerId,
        modelId: params.modelId,
        modelContextWindowTokens:
          orchestration.preflightFootprint.modelContextWindowTokens,
        tokensBefore: orchestration.preflightFootprint.totalEstimatedTokens,
        tokensAfter: orchestration.preflightFootprint.totalEstimatedTokens,
        status: "blocked",
        reason: orchestration.evaluation.reason,
        metadata: buildCompactionDecisionAuditMetadata({
          providerId: params.providerId,
          providerType: params.providerConfig.providerType,
          modelId: params.modelId,
          trigger: getCompactionEventTrigger(params.mode),
          status: "blocked",
          footprint: orchestration.preflightFootprint,
          footprintFields,
          budgetPolicy,
          reason: orchestration.evaluation.reason,
          result: "latest_boundary_payload_too_large",
          completionReason,
        }),
      }));
      throw buildSendError(orchestration.errorMessage);
    }
    if (orchestration.outcome === "manual_required") {
      clearLatestRunningSessionCompactionEvent(params.conversationId, params.mode);
      setConversationCompactionStatus(params.conversationId, {
        ...statusBeforeNewCompaction,
        phase: "needs_manual_compaction",
        updatedAt: new Date().toISOString(),
        reason: "manual_compaction_required",
        kind: params.mode,
        footprintAfter: {
          ...orchestration.preflightFootprint,
          reason: "manual_compaction_required",
        },
      });
      await waitForCurrentCompaction(recordConversationCompactionEvent({
        conversationId: params.conversationId,
        trigger: getCompactionEventTrigger(params.mode),
        providerId: params.providerId,
        modelId: params.modelId,
        modelContextWindowTokens:
          orchestration.preflightFootprint.modelContextWindowTokens,
        tokensBefore: orchestration.preflightFootprint.totalEstimatedTokens,
        tokensAfter: orchestration.preflightFootprint.totalEstimatedTokens,
        status: "skipped",
        reason: "manual_compaction_required",
        metadata: buildCompactionDecisionAuditMetadata({
          providerId: params.providerId,
          providerType: params.providerConfig.providerType,
          modelId: params.modelId,
          trigger: getCompactionEventTrigger(params.mode),
          status: "skipped",
          footprint: {
            ...orchestration.preflightFootprint,
            reason: "manual_compaction_required",
          },
          footprintFields,
          budgetPolicy,
          reason: "manual_compaction_required",
          result: "auto_compaction_disabled",
          completionReason,
        }),
      }));
      throw buildSendError(orchestration.errorMessage);
    }

    const { result } = orchestration;
    const appliedAuditDetails = buildAppliedCompactionAuditDetails({
      result,
      previousCheckpoint: currentCompactionState,
    });
    if (result.manualSkip) {
      clearLatestRunningSessionCompactionEvent(params.conversationId, params.mode);
      setConversationCompactionStatus(params.conversationId, statusBeforeNewCompaction);
      await waitForCurrentCompaction(recordConversationCompactionEvent({
        conversationId: params.conversationId,
        trigger: getCompactionEventTrigger(params.mode),
        providerId: params.providerId,
        modelId: params.modelId,
        modelContextWindowTokens: result.footprintBefore.modelContextWindowTokens,
        tokensBefore: result.footprintBefore.totalEstimatedTokens,
        tokensAfter: result.footprintAfter.totalEstimatedTokens,
        status: "skipped",
        reason: result.manualSkip.reason,
        metadata: buildCompactionDecisionAuditMetadata({
          providerId: params.providerId,
          providerType: params.providerConfig.providerType,
          modelId: params.modelId,
          trigger: getCompactionEventTrigger(params.mode),
          status: "skipped",
          footprintBefore: result.footprintBefore,
          footprintAfter: result.footprintAfter,
          footprintFields,
          budgetPolicy,
          reason: result.manualSkip.reason,
          result: "manual_compaction_skipped",
          completionReason,
          ...appliedAuditDetails,
        }),
      }));
      return result;
    }
    if (orchestration.shouldPersistCompaction) {
      if (result.compactionState) {
        completeLatestSessionCompactionEvent(
          params.conversationId,
          result.compactionState,
          params.mode,
        );
      }
      await waitForCurrentCompaction(persistConversationCompactionState(result.compactionState));
      await waitForCurrentCompaction(recordConversationCompactionEvent({
        conversationId: params.conversationId,
        trigger:
          result.compactionState?.lastTrigger ??
          getCompactionEventTrigger(params.mode),
        providerId: params.providerId,
        modelId: params.modelId,
        modelContextWindowTokens: footprintFields.modelContextWindowTokens,
        tokensBefore: result.footprintBefore.totalEstimatedTokens,
        tokensAfter: result.footprintAfter.totalEstimatedTokens,
        status: result.degraded ? "degraded" : "success",
        reason: result.footprintAfter.reason,
        metadata: buildCompactionDecisionAuditMetadata({
          providerId: params.providerId,
          providerType: params.providerConfig.providerType,
          modelId: params.modelId,
          trigger:
            result.compactionState?.lastTrigger ??
            getCompactionEventTrigger(params.mode),
          status: result.degraded ? "degraded" : "success",
          footprintBefore: result.footprintBefore,
          footprintAfter: result.footprintAfter,
          footprintFields,
          budgetPolicy,
          reason: result.footprintAfter.reason,
          result: result.usedExistingCompaction
            ? "used_existing_compaction"
            : "created_or_refreshed_compaction",
          completionReason,
          ...appliedAuditDetails,
        }),
      }));
    } else if (orchestration.hasCompaction) {
      completeLatestSessionCompactionEvent(
        params.conversationId,
        result.compactionState!,
        params.mode,
      );
      setConversationCompactionStatus(
        params.conversationId,
        resolveCompactionStatusFromState(result.compactionState!),
      );
    } else if (orchestration.hadCompaction && params.mode !== "blocking") {
      clearLatestRunningSessionCompactionEvent(params.conversationId, params.mode);
      await waitForCurrentCompaction(deleteConversationCompactionState(params.conversationId));
    } else {
      clearLatestRunningSessionCompactionEvent(params.conversationId, params.mode);
      setConversationCompactionStatus(params.conversationId, statusBeforeNewCompaction);
    }

    if (result.degraded) {
      devLogger.info(
        `Context compaction degraded conversation=${params.conversationId} ratio=${result.footprintAfter.totalContextRatio.toFixed(3)} reason=${result.footprintAfter.reason}`,
      );
    }

    return result;
  };

  const maybeCompactConversationAfterModelSwitch = async (params: {
    conversationId: string;
    previousProviderId: string | null;
    previousModelId: string | null;
    nextProviderId: string | null;
    nextModelId: string | null;
  }): Promise<void> => {
    if (
      !params.conversationId ||
      !params.previousProviderId ||
      !params.previousModelId ||
      !params.nextProviderId ||
      !params.nextModelId
    ) {
      return;
    }
    const runtime = getConversationRuntimeSnapshot(
      get().conversationRuntimeById,
      params.conversationId,
    );
    if (isConversationRuntimeActive(runtime)) {
      return;
    }

    const providerState = useProviderStore.getState();
    const previousProvider = providerState.providerConfigs.find(
      (provider) => provider.id === params.previousProviderId,
    );
    const nextProvider = providerState.providerConfigs.find(
      (provider) => provider.id === params.nextProviderId,
    );
    if (!previousProvider || !nextProvider) {
      return;
    }

    const previousWindow = getSelectedModelContextWindowTokens(
      params.previousProviderId,
      params.previousModelId,
      previousProvider.providerType,
    );
    const nextWindow = getSelectedModelContextWindowTokens(
      params.nextProviderId,
      params.nextModelId,
      nextProvider.providerType,
    );
    if (nextWindow >= previousWindow) {
      return;
    }

    const previousStatus =
      get().conversationCompactionStatusById[params.conversationId] ?? null;
    let providerAdmission: ProviderAdmission | undefined;
    let compactionFailure: unknown;
    let requestResources: ChatRequestResources | undefined;
    try {
      const compactionId = crypto.randomUUID();
      providerAdmission = await beginChatAdmission(params.conversationId, compactionId, compactionId, 'compaction');
      await getConversationCompactionState(params.conversationId);
      await ensureMessagesLoadedForConversation(params.conversationId);
      await ensureToolsLoaded();
      const orderedMessages = getOrderedConversationMessages(params.conversationId);
      if (orderedMessages.length < 3) {
        return;
      }

      const taskStatus = orderedMessages
        .map((message) => message.task_id)
        .find(Boolean)
        ? useTaskStore
            .getState()
            .getTaskById(orderedMessages.find((message) => message.task_id)?.task_id ?? "")
            ?.status ?? null
        : null;
      const internalAgentProfile = resolveInternalAgentProfile({
        mode: useAppStore.getState().mode,
        taskStatus,
      });
      const allowedToolIds = await getAllowedToolIdsForCurrentMode(
        internalAgentProfile,
      );
      const preparedRequest = await prepareMessagesForRequest(
        params.conversationId,
        allowedToolIds,
        internalAgentProfile,
      );
      requestResources = preparedRequest.resources;
      const { footprintFields } = getSelectedModelContext(
        params.nextProviderId,
        params.nextModelId,
        nextProvider.providerType,
      );
      const toolDefinitions = getToolDefinitionsForIds(allowedToolIds);
      const budgetPolicy = await loadContextBudgetPolicy();
      const preparedMessagesForContext = normalizeMessagesForProviderContext(
        nextProvider.providerType,
        preparedRequest.preparedMessages,
      );
      const footprint = estimateConversationFootprint({
        systemMessage: preparedRequest.systemMessage,
        preparedMessages: preparedMessagesForContext,
        orderedMessages: preparedRequest.orderedMessages,
        citations: preparedRequest.citations,
        toolDefinitions,
        ...footprintFields,
        providerType: nextProvider.providerType,
        providerId: params.nextProviderId,
        baseUrl: nextProvider.baseUrl,
        modelId: params.nextModelId,
        estimateSerializedPayloadTokens: (messages) =>
          estimateSerializedPayloadTokensForProvider({
            messages,
            providerType: nextProvider.providerType,
            providerId: params.nextProviderId!,
            baseUrl: nextProvider.baseUrl,
            modelId: params.nextModelId!,
          }),
        countProviderInputItems: shouldCountProviderInputItemsForContext(
          nextProvider.providerType,
        ),
        mode: "model_switch",
        budgetPolicy,
      });
      if (!isBlockableContextOverUsableBudget(footprint)) {
        return;
      }

      if (budgetPolicy.auto === false) {
        setConversationCompactionStatus(params.conversationId, {
          ...previousStatus,
          phase: "needs_manual_compaction",
          updatedAt: new Date().toISOString(),
          reason: "manual_compaction_required",
          kind: "model_switch",
          footprintAfter: {
            ...footprint,
            reason: "manual_compaction_required",
          },
        });
        await recordConversationCompactionEvent({
          conversationId: params.conversationId,
          trigger: "model_switch",
          providerId: params.nextProviderId,
          modelId: params.nextModelId,
          modelContextWindowTokens: footprint.modelContextWindowTokens,
          tokensBefore: footprint.totalEstimatedTokens,
          tokensAfter: footprint.totalEstimatedTokens,
          status: "skipped",
          reason: "manual_compaction_required",
          metadata: buildCompactionDecisionAuditMetadata({
            providerId: params.nextProviderId,
            providerType: nextProvider.providerType,
            modelId: params.nextModelId,
            trigger: "model_switch",
            status: "skipped",
            footprintAfter: {
              ...footprint,
              reason: "manual_compaction_required",
            },
            footprintFields,
            budgetPolicy,
            reason: "manual_compaction_required",
            result: "auto_compaction_disabled",
          }),
        });
        void refreshConversationContextDiagnostics(params.conversationId, {
          mode: "full",
          providerContext: {
            providerId: params.nextProviderId,
            providerType: nextProvider.providerType,
            baseUrl: nextProvider.baseUrl ?? "",
            modelId: params.nextModelId,
          },
        });
        return;
      }

      const resolvedApiKey =
        nextProvider.isLocal || providerHasAuthSession(nextProvider)
          ? nextProvider.apiKey
          : await providerState.resolveProviderApiKey(params.nextProviderId);
      const providerConfigForUse = {
        ...nextProvider,
        apiKey: resolvedApiKey,
        apiKeyLoaded: nextProvider.apiKeyLoaded || resolvedApiKey !== undefined,
      };

      setConversationCompactionStatus(params.conversationId, {
        ...previousStatus,
        phase: "model_switch_compacting",
        updatedAt: new Date().toISOString(),
        reason: "model_window_shrank",
        kind: "model_switch",
        footprintAfter: footprint,
      });
      await compactConversationMessages({
        providerAdmission,
        conversationId: params.conversationId,
        providerId: params.nextProviderId,
        modelId: params.nextModelId,
        reasoningEffort: providerState.selectedReasoningEffort,
        providerConfig: providerConfigForUse,
        allowedToolIds,
        systemMessage: preparedRequest.systemMessage,
        preparedMessages: preparedRequest.preparedMessages,
        orderedMessages: preparedRequest.orderedMessages,
        citations: preparedRequest.citations,
        mode: "model_switch",
        forceCompaction: true,
        forcePrune: true,
        displayAfterMessageId:
          preparedRequest.orderedMessages.at(-1)?.id ?? null,
      });
      void refreshConversationContextDiagnostics(params.conversationId, {
        mode: "full",
        providerContext: {
          providerId: params.nextProviderId,
          providerType: nextProvider.providerType,
          baseUrl: nextProvider.baseUrl ?? "",
          modelId: params.nextModelId,
        },
      });
    } catch (error) {
      compactionFailure = error;
      const normalized = toServiceError(error);
      setConversationCompactionStatus(params.conversationId, previousStatus);
      set({ lastError: normalized.message });
    } finally {
      requestResources?.release();
      if (providerAdmission?.kind === 'globalChat') {
        try {
          await tauriIpc.chatAdmissionFinishCompaction(providerAdmission.context, params.conversationId,
            getCompactionFinalizationInput(params.conversationId));
        } catch (error) {
          if (!compactionFailure) set({ lastError: toServiceError(error).message });
        }
      }
    }
  };

  const ensureToolsLoaded = async (): Promise<void> => {
    const toolsState = useToolsStore.getState();
    if (Object.keys(toolsState.internalTools).length > 0) return;
    await toolsState.loadSettings();
  };

  const getModePolicyForCurrentMode = async (
    modeOverride?: AppMode,
    projectIdOverride?: string | null,
  ): Promise<{
    allowedToolIds: string[];
    enforceMacroOnlyWrites: boolean;
  }> => {
    const mode = modeOverride ?? useAppStore.getState().mode;
    const adjustAllowedToolIds = (allowedToolIds: string[]): string[] =>
      mode === "Architect"
        ? getArchitectProfileAdjustedToolIds(demoWorkflowJourney ? allowedToolIds : allowedToolIds.filter(id => !isRepositoryToolId(id)))
        : allowedToolIds;

    if (tauriIpc.isTauriAvailable()) {
      try {
        const backendPolicy = await tauriIpc.getToolModePolicy(mode);
        return {
          allowedToolIds: adjustAllowedToolIds(backendPolicy.allowed_tool_ids),
          enforceMacroOnlyWrites: backendPolicy.enforce_macro_only_writes,
        };
      } catch (error) {
        console.warn(
          "Failed to load backend tool policy, using local fallback:",
          error,
        );
      }
    }

    if (canUseRemoteKernel()) {
      const projectId = projectIdOverride ?? useAppStore.getState().selectedProjectId;
      if (!projectId) {
        return { allowedToolIds: [], enforceMacroOnlyWrites: true };
      }
      try {
        const backendPolicy = await getRemoteToolModePolicy(mode, projectId);
        return {
          allowedToolIds: adjustAllowedToolIds(backendPolicy.allowed_tool_ids),
          enforceMacroOnlyWrites: backendPolicy.enforce_macro_only_writes,
        };
      } catch (error) {
        console.warn(
          "Failed to load remote backend tool policy; tools remain disabled:",
          error,
        );
        return { allowedToolIds: [], enforceMacroOnlyWrites: true };
      }
    }

    const fallback = getLocalToolModePolicy(mode);
    return {
      allowedToolIds: adjustAllowedToolIds(fallback.allowedToolIds),
      enforceMacroOnlyWrites: fallback.enforceMacroOnlyWrites,
    };
  };

  const isSourceToolEnabled = async (
    toolId: string,
    modeOverride?: AppMode,
    agentTypeOverride?: AgentType | null,
  ): Promise<boolean> => {
    const mode = modeOverride ?? useAppStore.getState().mode;
    const toolsState = useToolsStore.getState();
    if (isMCPToolId(toolId)) {
      if (
        mode === "Implement" &&
        agentTypeOverride === "plan" &&
        !isToolAllowedForImplementAgent("plan", toolId)
      ) {
        return false;
      }
      return toolsState.getEnabledMCPToolIds().includes(toolId);
    }

    const modePolicy = await getModePolicyForCurrentMode(mode);
    if (!modePolicy.allowedToolIds.includes(toolId)) {
      return false;
    }
    if (
      mode === "Implement" &&
      agentTypeOverride === "plan" &&
      !isToolAllowedForImplementAgent("plan", toolId)
    ) {
      return false;
    }

    if (mode === "Chat") {
      return toolsState.isChatToolEnabled(toolId);
    }

    return toolsState.isToolEnabled(toolId);
  };

  const normalizeContextLookup = (value?: string): string =>
    (value || "")
      .trim()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();

  const getCitationBody = (citation: Citation): string => {
    const body = citation.content ?? citation.snippet ?? "";
    return citation.path?.startsWith("tool-output://") ? body : body.trim();
  };

  const normalizeSourcePassageText = (value: string): string =>
    value.replace(/\s+/g, " ").trim();

  const citationContainsSourcePassage = (
    citation: Citation,
    normalizedPassage: string,
  ): boolean =>
    [citation.content, citation.snippet]
      .filter((value): value is string => typeof value === "string")
      .some((value) =>
        normalizeSourcePassageText(value).includes(normalizedPassage),
      );

  const isSourcePassagePresentInConversationContext = async (
    conversationId: string,
    passage: string,
  ): Promise<boolean> => {
    const normalizedPassage = normalizeSourcePassageText(passage);
    if (!normalizedPassage) return false;
    const citationsState = useCitationsStore.getState();
    const contextCitations =
      citationsState.getConversationContextCitations(conversationId);
    if (
      contextCitations.some((citation) =>
        citationContainsSourcePassage(citation, normalizedPassage),
      )
    ) {
      return true;
    }

    for (const citation of contextCitations) {
      if (typeof citation.content === "string") continue;
      const loadedCitation =
        await useCitationsStore.getState().ensureCitationContentLoaded(citation.id);
      if (
        loadedCitation &&
        citationContainsSourcePassage(loadedCitation, normalizedPassage)
      ) {
        return true;
      }
    }

    return false;
  };

  const getFileRefRelativePath = (
    ref: (ContextReference | PersistedContextReference) & { kind: "file" },
  ): string => {
    if ("relativePath" in ref && ref.relativePath) return ref.relativePath;
    if ("data" in ref && "relativePath" in ref.data && ref.data.relativePath) {
      return ref.data.relativePath;
    }
    return getFileRefPath(ref);
  };

  const getFileRefProjectId = (
    ref: (ContextReference | PersistedContextReference) & { kind: "file" },
  ): string | null => {
    if ("projectId" in ref && ref.projectId) return ref.projectId;
    if ("data" in ref && "projectId" in ref.data && ref.data.projectId) {
      return ref.data.projectId;
    }
    return null;
  };

  const getConversationFileRefs = (
    conversationId: string,
  ): Array<(ContextReference | PersistedContextReference) & { kind: "file" }> => {
    const messageRefs = getOrderedConversationMessages(conversationId)
      .flatMap((message) => message.context_refs ?? [])
      .filter(isFileContextRef);
    const composerRefs = get().composerContextRefs.filter(
      (ref): ref is ContextReference & { kind: "file" } => ref.kind === "file",
    );
    const seen = new Set<string>();
    return [...messageRefs, ...composerRefs].filter((ref) => {
      const key = `${ref.id}:${getFileRefPath(ref)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  const findFileRefForRequest = (
    refs: Array<(ContextReference | PersistedContextReference) & { kind: "file" }>,
    requested: string,
  ) =>
    refs.find((ref) => {
      const title = normalizeContextLookup(ref.title);
      const path = normalizeContextLookup(getFileRefPath(ref));
      const relativePath = normalizeContextLookup(getFileRefRelativePath(ref));
      return (
        requested === title ||
        requested === path ||
        requested === relativePath ||
        title.includes(requested) ||
        path.includes(requested) ||
        relativePath.includes(requested)
      );
    }) ?? null;

  const readWorkspaceFileRef = async (
    conversationId: string,
    ref: (ContextReference | PersistedContextReference) & { kind: "file" },
    args: Record<string, unknown>,
  ): Promise<string> => {
    const executionContext = resolveConversationExecutionContext(conversationId);
    const projectId = getFileRefProjectId(ref);
    const workspacePath =
      (projectId ? executionContext.workspacePathsByProjectId[projectId] : null) ||
      executionContext.workspacePath;
    if (!workspacePath) {
      return `File not available: Macro has no workspace path for "${getFileRefPath(ref)}".`;
    }

    const readPath = getFileRefRelativePath(ref);
    try {
      const result = await tauriIpc.fsReadFileWithOptions({
        path: readPath,
        workspacePath,
        allowOutsideWorkspace: false,
      });
      if (result.is_binary) {
        return `FILE: ${getFileRefPath(ref)}\nSOURCE: WORKSPACE\n\nBinary file (${result.size} bytes, encoding=${result.encoding}).`;
      }
      // Record the read content on the conversation's context citation so
      // mark_source_passage provenance validation can match passages from
      // workspace files (addCitation dedupes file citations by path).
      useCitationsStore.getState().addCitation({
        type: "file",
        scope: "context",
        source: getFileRefPath(ref),
        title: ref.title || getFileRefPath(ref),
        path: getFileRefPath(ref),
        content: result.content,
        messageId: `workspace-read-${Date.now()}`,
        conversationId,
      });
      return formatConversationFilePage({
        label: getFileRefPath(ref),
        source: "WORKSPACE",
        content: result.content,
        args,
        language: result.language,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `File not available: failed to read "${getFileRefPath(ref)}" from workspace. ${message}`;
    }
  };

  const readConversationFileContext = async (
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<string> => {
    const requestedRaw = typeof args.file === "string" ? args.file.trim() : "";
    const requested = normalizeContextLookup(requestedRaw);
    const extractText = args.extract_text === true;
    const fileCitations = useCitationsStore
      .getState()
      .getConversationContextCitations(conversationId)
      .filter((citation) => citation.type === "file" || citation.type === "document");
    const fileRefs = getConversationFileRefs(conversationId);
    const available = [
      ...fileCitations
      .map((citation) => citation.path || citation.title || citation.source)
        .filter(Boolean),
      ...fileRefs.map(getFileRefPath),
    ];

    if (!requested) {
      return `No file provided. Available files: ${available.join(", ") || "none"}`;
    }

    const match = fileCitations.find((citation) => {
      const title = normalizeContextLookup(citation.title);
      const source = normalizeContextLookup(citation.source);
      const path = normalizeContextLookup(citation.path);
      return (
        requested === title ||
        requested === source ||
        requested === path ||
        title.includes(requested) ||
        source.includes(requested) ||
        path.includes(requested)
      );
    });

    const matchedFileRef = findFileRefForRequest(fileRefs, requested);

    if (!match && !matchedFileRef) {
      return `File not found in context: "${requestedRaw}". Available files: ${
        available.join(", ") || "none"
      }`;
    }

    const hydratedMatch = match
      ? await useCitationsStore.getState().ensureCitationContentLoaded(match.id)
      : null;
    const matchForRead = hydratedMatch ?? match;
    const matchedCitationHasContent = typeof matchForRead?.content === "string";
    if (matchedFileRef && !matchedCitationHasContent) {
      return readWorkspaceFileRef(conversationId, matchedFileRef, args);
    }

    if (!matchForRead) {
      return `File not found in context: "${requestedRaw}". Available files: ${
        available.join(", ") || "none"
      }`;
    }

    const label = matchForRead.path || matchForRead.title || matchForRead.source;
    const content = readConversationFileBody(matchForRead);
    const extractNotice =
      extractText && /\.docx$/i.test(label || "")
        ? "Note: extract_text=true requested. Rich DOCX extraction is not available in this build; using available context text."
        : "";

    if (!content && !matchedCitationHasContent) {
      return `FILE: ${label}\nSOURCE: CONTEXT_SNIPPET\n\nNo textual content available for this file in context.${extractNotice ? `\n\n${extractNotice}` : ""}`;
    }
    return formatConversationFilePage({
      label,
      source: "CONTEXT_SNIPPET",
      content,
      args,
      language: matchForRead.language,
      notice: extractNotice,
    });
  };

  const normalizeSourcePassageKind = (value: unknown): SourcePassageKind | undefined =>
    value === "interesting" || value === "used" ? value : undefined;

  const readConversationSources = async (
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<string> => {
    const rawKind = typeof args.kind === "string" ? args.kind : "all";
    const kind = rawKind === "interesting" || rawKind === "used" ? rawKind : "all";
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.min(50, Math.max(1, Math.floor(args.limit)))
        : 50;
    const includeSnippet = args.include_snippet !== false;
    let citations = useCitationsStore
      .getState()
      .getConversationSourceCitations(conversationId)
      .filter((citation) => {
        const citationKind = citation.kind || "used";
        if (kind !== "all" && citationKind !== kind) return false;
        if (!query) return true;
        return [
          citation.id,
          citation.title,
          citation.source,
          citation.url,
          citation.reason,
          citation.snippet,
          citation.content,
        ]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(query));
      })
      .slice(0, limit);

    if (includeSnippet) {
      citations = (
        await Promise.all(
          citations.map((citation) =>
            useCitationsStore
              .getState()
              .ensureCitationContentLoaded(citation.id),
          ),
        )
      ).filter((citation): citation is Citation => Boolean(citation));
    }

    if (citations.length === 0) {
      return "No source passages available.";
    }

    return [
      "Saved source passages:",
      ...citations.map((citation, index) => {
        const lines = [
          `[${index + 1}] citation_id=${citation.id}`,
          `Title: ${citation.title}`,
          `Kind: ${citation.kind || "used"}`,
          `Source: ${citation.source}`,
        ];
        if (citation.url) lines.push(`URL: ${citation.url}`);
        if (citation.reason) lines.push(`Reason: ${citation.reason}`);
        if (includeSnippet) lines.push(`Passage: ${getCitationBody(citation)}`);
        return lines.join("\n");
      }),
    ].join("\n\n");
  };

  const editConversationSource = (
    conversationId: string,
    args: Record<string, unknown>,
  ): string => {
    const citationId = typeof args.citation_id === "string" ? args.citation_id.trim() : "";
    const action = typeof args.action === "string" ? args.action.trim() : "";
    if (!citationId) return "Missing citation_id for edit_source_passage.";
    if (!["update", "reclassify", "delete"].includes(action)) {
      return 'Missing or invalid action for edit_source_passage. Use "update", "reclassify", or "delete".';
    }

    const citationsState = useCitationsStore.getState();
    const existing = citationsState
      .getConversationSourceCitations(conversationId)
      .find((citation) => citation.id === citationId);
    if (!existing) {
      return `Source passage not found: ${citationId}`;
    }

    if (action === "delete") {
      citationsState.removeCitation(citationId);
      return `Source passage deleted (citation_id=${citationId}).`;
    }

    const kind = normalizeSourcePassageKind(args.kind);
    if (action === "reclassify" && !kind) {
      return 'Missing kind for action="reclassify". Use "interesting" or "used".';
    }

    const updated = citationsState.updateSourcePassage({
      conversationId,
      citationId,
      title: typeof args.title === "string" ? args.title : undefined,
      passage: typeof args.passage === "string" ? args.passage : undefined,
      source: typeof args.source === "string" ? args.source : undefined,
      url: typeof args.url === "string" ? args.url : undefined,
      kind,
      reason:
        "reason" in args
          ? typeof args.reason === "string"
            ? args.reason
            : null
          : undefined,
    });

    return updated
      ? `Source passage updated (citation_id=${citationId}).`
      : `Source passage update failed (citation_id=${citationId}).`;
  };

  const handleTaskTodoToolCall = async (
    conversationId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string | undefined> => {
    if (toolName !== "task_todo_get" && toolName !== "task_todo_update") {
      return undefined;
    }

    const taskState = useTaskStore.getState();
    const executionContext = resolveConversationExecutionContext(conversationId);
    const selectedTaskId = useAppStore.getState().selectedTaskId;
    const currentTask = resolveConversationImplementTask(
      conversationId,
      executionContext,
      selectedTaskId,
    );
    if (isStandaloneImplementTask(currentTask)) {
      return formatStandaloneArchitectToolUnavailable(toolName);
    }

    const target = await resolveTaskTodoTarget({
      args,
      executionContext,
      selectedTaskId,
      tasks: taskState.tasks,
      getArchitectPlan,
      mutating: toolName === "task_todo_update",
    });
    if (toolName === "task_todo_get") {
      return formatTaskTodoResult("task_todo_get", target);
    }

    const nextTodos = applyTaskTodoOperations(target.node.todos, args.operations);
    const nextNodes = (target.plan.nodes || []).map((node) =>
      node.id === target.node.id ? { ...node, todos: nextTodos } : node,
    );
    await updateArchitectPlan({
      branchName: target.branchName,
      planId: target.plan.id,
      nodes: nextNodes,
      setActive: false,
    });

    const appState = useAppStore.getState();
    if (appState.activeArchitectPlanId === target.plan.id) {
      appState.setPlanNodes(nextNodes);
    }
    await useTaskStore.getState().refreshFromPlan();

    const updatedTarget = await resolveTaskTodoTarget({
      args: { task_id: target.task.id },
      executionContext: resolveConversationExecutionContext(conversationId),
      selectedTaskId: useAppStore.getState().selectedTaskId,
      tasks: useTaskStore.getState().tasks,
      getArchitectPlan,
    });
    return formatTaskTodoResult("task_todo_update", updatedTarget);
  };

  const handleTaskArtifactToolCall = async (
    conversationId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string | undefined> => {
    if (
      toolName !== "task_artifact_list" &&
      toolName !== "task_artifact_get" &&
      toolName !== "task_artifact_put"
    ) {
      return undefined;
    }

    const taskState = useTaskStore.getState();
    const executionContext = resolveConversationExecutionContext(conversationId);
    const selectedTaskId = useAppStore.getState().selectedTaskId;
    const currentTask = resolveConversationImplementTask(
      conversationId,
      executionContext,
      selectedTaskId,
    );
    if (isStandaloneImplementTask(currentTask)) {
      return formatStandaloneArchitectToolUnavailable(toolName);
    }

    const target = await resolveTaskArtifactTarget({
      args,
      executionContext,
      selectedTaskId,
      tasks: taskState.tasks,
      getArchitectPlan,
      mutating: toolName === "task_artifact_put",
    });

    if (toolName === "task_artifact_list") {
      return formatTaskArtifactListResult(target, args);
    }
    if (toolName === "task_artifact_get") {
      return formatTaskArtifactGetResult(target, args);
    }

    const artifact = await putTaskArtifact({ target, args });
    return formatTaskArtifactPutResult(artifact);
  };

  const getLoadedAgentCodeCheckpoints = async (
    conversationId: string,
  ): Promise<AgentCodeCheckpoint[]> => {
    const cached = get().agentCodeCheckpointsByConversationId[conversationId];
    if (deletedConversationIds.has(conversationId)) {
      return [];
    }
    if (cached) {
      return cached;
    }

    const existingPromise =
      agentCodeCheckpointLoadPromisesByConversationId.get(conversationId);
    if (existingPromise) {
      return existingPromise;
    }

    const loadPromise = loadAgentCodeCheckpoints(conversationId);
    agentCodeCheckpointLoadPromisesByConversationId.set(
      conversationId,
      loadPromise,
    );
    try {
      const checkpoints = await loadPromise;
      if (deletedConversationIds.has(conversationId)) {
        return [];
      }
      set((state) => ({
        agentCodeCheckpointsByConversationId: {
          ...state.agentCodeCheckpointsByConversationId,
          [conversationId]: checkpoints,
        },
      }));
      return checkpoints;
    } finally {
      agentCodeCheckpointLoadPromisesByConversationId.delete(conversationId);
    }
  };

  const serializeAgentCodeCheckpointMutation = async <T>(
    conversationId: string,
    mutate: () => Promise<T>,
  ): Promise<T> => {
    const previous =
      checkpointMutationQueuesByConversationId.get(conversationId) ??
      Promise.resolve();
    let release!: () => void;
    const slot = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.catch(() => undefined).then(() => slot);
    checkpointMutationQueuesByConversationId.set(conversationId, queued);
    await previous.catch(() => undefined);
    try {
      return await mutate();
    } finally {
      release();
      if (checkpointMutationQueuesByConversationId.get(conversationId) === queued) {
        checkpointMutationQueuesByConversationId.delete(conversationId);
      }
    }
  };

  const persistAgentCodeCheckpointsForConversation = async (
    conversationId: string,
    checkpoints: AgentCodeCheckpoint[],
  ): Promise<void> => {
    if (deletedConversationIds.has(conversationId)) {
      return;
    }
    await saveAgentCodeCheckpoints(conversationId, checkpoints);
    if (deletedConversationIds.has(conversationId)) return;
    set((state) => ({
      agentCodeCheckpointsByConversationId: {
        ...state.agentCodeCheckpointsByConversationId,
        [conversationId]: checkpoints,
      },
    }));
  };

  const recordAgentCodeCheckpoint = async (params: {
    conversationId: string;
    turnId?: string | null;
    assistantMessageId: string;
    toolCallId?: string;
    toolName: string;
    files: AgentCodeCheckpointFile[];
  }): Promise<void> => {
    if (params.files.length === 0) {
      return;
    }

    if (deletedConversationIds.has(params.conversationId)) {
      return;
    }

    await serializeAgentCodeCheckpointMutation(params.conversationId, async () => {
      const existing = await getLoadedAgentCodeCheckpoints(params.conversationId);
      if (deletedConversationIds.has(params.conversationId)) {
        return;
      }
      const checkpoint = createAgentCodeCheckpoint(existing, params);
      await persistAgentCodeCheckpointsForConversation(
        params.conversationId,
        appendAgentCodeCheckpoint(existing, checkpoint),
      );
    });
  };

  const rememberAssistantTurnContext = (
    assistantMessageId: string,
    conversationId: string,
    mode: AppMode,
    agentType: AgentType | null,
  ) => {
    assistantTurnContextByMessageId.set(assistantMessageId, {
      conversationId,
      mode,
      agentType,
    });
  };

  const handleToolCall = createChatToolExecution({
    runtime: {
      read: (id) => getConversationRuntimeSnapshot(get().conversationRuntimeById, id),
      messages: (id) => get().getConversationMessages(id),
      updateTrace: updateAssistantToolTraceStatus,
      persistPartial: (message) => persistAssistantPartialStreamResult(message),
    },
    approvals: {
      get epoch() { return toolApprovalRuntimeEpoch; },
      resolvers: pendingToolApprovalResolvers,
      settlements: pendingToolApprovalSettlements,
      beforeEffects: pendingToolApprovalBeforeEffects,
      mutationVersions: approvalMutationVersions,
      challenges: gitStageCommitChallengesByAssistantTurn,
      serialize: serializeToolApproval,
      pending: (id) => get().pendingToolApprovalByConversationId[id],
      publish: (id, value, expected) => set((state) => {
        if (expected && state.pendingToolApprovalByConversationId[id] !== expected) return state;
        const next = { ...state.pendingToolApprovalByConversationId };
        if (value) next[id] = value;
        else delete next[id];
        return { pendingToolApprovalByConversationId: next };
      }),
      grants: (id) => get().conversationApprovalGrantsByConversationId[id] ?? [],
      writeGrants: (id, grants) => set((state) => ({
        conversationApprovalGrantsByConversationId: {
          ...state.conversationApprovalGrantsByConversationId,
          [id]: grants,
        },
      })),
    },
    policy: {
      isPlanReplicaDivergence: isArchitectPlanReplicaDivergenceError,
      resolveMcpRuntime: resolveScopedMcpRuntime,
      webConfig: getStreamingWebSearchConfig,
      isSourceToolEnabled,
      executionContext: resolveConversationExecutionContext,
      loadRiskLevel: loadToolRiskLevelPreference,
      mcpRuntime: () => {
        const tools = useToolsStore.getState();
        return { servers: tools.mcpServers ?? [], tools: tools.getEnabledMCPTools() };
      },
    },
    sources: {
      readFile: readConversationFileContext,
      readSources: readConversationSources,
      editSource: editConversationSource,
      containsPassage: isSourcePassagePresentInConversationContext,
      addWebCitations: (...args) => useCitationsStore.getState().addWebCitations(...args),
      addCitation: (citation) => useCitationsStore.getState().addCitation(citation),
      addSourcePassage: (passage) => useCitationsStore.getState().addSourcePassage(passage),
    },
    handlers: {
      configVirtualScope: handleConfigVirtualScopeToolCall,
      // Resolve on invocation: Skills can import this store during module initialization.
      skill: (...args) => handleSkillToolCall(...args),
      mcp: callScopedMcpTool,
      taskTodo: handleTaskTodoToolCall,
      taskArtifact: handleTaskArtifactToolCall,
      architect: async (params) => {
        const { handleAgsdlToolCall, AgsdlAuthoringRefusal } = await import("./agsdl/tools");
        try {
          if (params.toolName === "agsdl_save_version" || params.toolName === "agsdl_download") {
            const { runSystemVersionAction } = await import("./agsdl/versionActions");
            const toolName = params.toolName;
            if (demoWorkflowJourney) {
              const plan = useAppStore.getState().activePlanContext;
              if (!plan) throw new AgsdlAuthoringRefusal("Select a system in Architect.");
              return await runSystemVersionAction({ ...params, toolName,
                demoTarget: { planId: plan.id, branchName: plan.targetBranch },
                isCurrent: () => params.isCurrent() && useAppStore.getState().mode === "Architect" && useAppStore.getState().activePlanContext === plan,
              });
            }
            const blueprint = selectedBlueprintForConversation(params.conversationId);
            if (!blueprint) throw new AgsdlAuthoringRefusal("Select the system draft in Architect.");
            return await runSystemVersionAction({ ...params, toolName, blueprintId: blueprint.id,
              isCurrent: () => params.isCurrent() && useAppStore.getState().mode === "Architect" &&
                selectedBlueprintForConversation(params.conversationId) === blueprint,
            });
          }
          if (demoWorkflowJourney) return await handleAgsdlToolCall(params);
          const blueprint = selectedBlueprintForConversation(params.conversationId);
          if (!blueprint || useAppStore.getState().mode !== "Architect") throw new AgsdlAuthoringRefusal("The blueprint is no longer selected.");
          return await handleAgsdlToolCall({ ...params, blueprintId: blueprint.id,
            isCurrent: () => params.isCurrent() && useAppStore.getState().mode === "Architect" &&
              selectedBlueprintForConversation(params.conversationId) === blueprint });

        } catch (error) {
          if (error instanceof AgsdlAuthoringRefusal) return {
            kind: "result" as const, result: error.message, isError: true, errorKind: "validation" as const,
          };
          throw error;
        }
      },
    },
    terminal: {
      cachedSession: (id) => useTerminalStore.getState().sessions[id],
      createSession: (params) => useTerminalStore.getState().createSession(params),
      readSession: (id) => useTerminalStore.getState().readSession(id),
      runCommand: (params) => useTerminalStore.getState().runCommand(params),
      killSession: (id, executionId) => useTerminalStore.getState().killSession(id, executionId),
    },
    workspace: {
      executor: () => import("../services/workspaceToolExecutor"),
      resolvePromotion: resolveContextPromotionRequest,
      promote: (id, projects, options) => useTaskStore.getState().promoteTaskContextProjects(id, projects, options),
      recordCheckpoint: recordAgentCodeCheckpoint,
    },
  });

  const spillToolResultWithArtifact = async (
    operation: Pick<FrozenToolCallContext, "conversationId" | "assistantMessageId">,
    toolName: string,
    toolCallId: string | undefined,
    result: string,
  ): Promise<string> => {
    const normalizedToolCallId = toolCallId?.trim();
    toolResultArtifactSequence += 1;
    const attemptId =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `${Date.now()}-${toolResultArtifactSequence}`;
    const artifactKey = encodeURIComponent(
      `${operation.assistantMessageId}-${normalizedToolCallId || `${toolName}-anonymous`}-attempt-${attemptId}`,
    );
    const artifactPath = `tool-output://${encodeURIComponent(operation.conversationId)}/${artifactKey}.txt`;
    const spilled = buildSpilledToolResultPreview({
      toolName,
      result,
      artifactPath,
    });
    try {
      await useCitationsStore.getState().addCitationAndPersist({
        type: "file",
        scope: "context",
        source: artifactPath,
        title: `Tool output: ${toolName}`,
        snippet: spilled.preview.slice(0, 500),
        content: result,
        path: artifactPath,
        language: "text",
        sizeBytes: spilled.totalBytes,
        messageId: operation.assistantMessageId,
        conversationId: operation.conversationId,
      });
      return spilled.preview;
    } catch (error) {
      console.warn('[tool-output] Failed to persist recoverable output:', error);
      throw new ToolResultPreservationError(buildSpilledToolResultPreview({
        toolName,
        result,
        artifactPath: null,
      }).preview);
    }
  };

  const preserveLargeToolResult = async (
    operation: Pick<FrozenToolCallContext, "conversationId" | "assistantMessageId">,
    toolName: string,
    toolCallId: string | undefined,
    resolution: ToolCallResolution | string | void,
  ): Promise<ToolCallResolution | string | void> => {
    return preserveToolResultContent(toolName, resolution, (text) =>
      spillToolResultWithArtifact(operation, toolName, toolCallId, text),
    );
  };

  const getThrownToolErrorMessage = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    if (error && typeof error === "object") {
      const maybeMessage = (error as { message?: unknown }).message;
      if (typeof maybeMessage === "string" && maybeMessage.trim()) {
        return maybeMessage;
      }
      const maybeError = (error as { error?: unknown }).error;
      if (typeof maybeError === "string" && maybeError.trim()) {
        return maybeError;
      }
      try {
        return JSON.stringify(error);
      } catch {
        return Object.prototype.toString.call(error);
      }
    }
    return String(error);
  };

  const buildBoundedToolCallError = async (
    operation: Pick<FrozenToolCallContext, "conversationId" | "assistantMessageId">,
    toolName: string,
    toolCallId: string | undefined,
    error: unknown,
  ): Promise<unknown> => {
    const rawMessage = getThrownToolErrorMessage(error);
    if (!shouldSpillToolResult(toolName, rawMessage)) {
      return error;
    }
    const preview = await spillToolResultWithArtifact(
      operation,
      toolName,
      toolCallId,
      rawMessage,
    );
    return new Error(preview);
  };

  const getOrderedConversationMessages = (conversationId: string) => {
    const state = get();
    return getConversationMessagesFromState(state, conversationId);
  };

  const cloneChatMessageForDiagnostics = (message: ChatMessage): ChatMessage => ({
    ...message,
    tool_traces: message.tool_traces
      ? message.tool_traces.map((trace) => ({ ...trace }))
      : message.tool_traces,
    provider_input_items: cloneProviderInputItems(message.provider_input_items),
  });

  const cloneCitationForDiagnostics = (citation: Citation): Citation => ({
    ...citation,
  });

  const isPersistedContextRefKind = (value: string): value is ContextRefKind =>
    value === "plan-node" ||
    value === "predicted-branch" ||
    value === "skill" ||
    value === "file" ||
    value === "source" || value === "agsdl" || value === "conversation";

  const parsePersistedContextRefsJson = (
    raw: string | null | undefined,
  ): PersistedContextReference[] => {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is PersistedContextReference => {
        if (!item || typeof item !== "object") return false;
        const candidate = item as Partial<PersistedContextReference>;
        return (
          typeof candidate.id === "string" &&
          typeof candidate.kind === "string" &&
          isPersistedContextRefKind(candidate.kind) &&
          typeof candidate.title === "string"
        );
      });
    } catch {
      return [];
    }
  };

  const createFallbackSkillManifest = (
    ref: PersistedContextReference,
  ): SkillManifest => {
    const rootPath =
      ref.source?.rootPath ||
      ref.location?.uri ||
      ref.skillFilePath ||
      ref.id;
    return {
      id: ref.id,
      name: ref.title,
      description: ref.subtitle ?? "",
      rootPath,
      skillFilePath: ref.skillFilePath ?? null,
      location: ref.location ?? { kind: "local", uri: rootPath },
      source: ref.source ?? { kind: "global", rootPath },
      resources: [],
      scripts: [],
      contentHash: ref.contentHash,
      validationErrors: [],
      isValid: true,
    };
  };

  const rebuildComposerContextRef = (
    conversationId: string,
    ref: PersistedContextReference,
  ): ContextReference | null => {
    const appState = useAppStore.getState();
    if (ref.kind === "agsdl") {
      return ref.agsdl ? { id: ref.id, kind: ref.kind, title: ref.title, data: ref.agsdl } : null;
    }
    if (ref.kind === "conversation") {
      if (ref.archive) return { id: ref.id, kind: 'conversation', title: ref.title,
        subtitle: ref.subtitle, data: { conversationId: ref.archive.conversationId, archive: structuredClone(ref.archive) } };
      if (!ref.conversationId || ref.conversationId !== ref.id) return null;
      const source = get().conversations.find((candidate) => candidate.id === ref.conversationId);
      const target = get().conversations.find((candidate) => candidate.id === conversationId);
      if (ref.conversationId === conversationId || (source && target && source.project_id !== target.project_id)) return null;
      return { id: ref.conversationId, kind: "conversation", title: source?.title ?? ref.title,
        subtitle: ref.subtitle, data: { conversationId: ref.conversationId } };
    }
    if (ref.kind === "source") {
      const citation = useCitationsStore
        .getState()
        .citations.find(
          (candidate) =>
            candidate.id === ref.id &&
            candidate.conversationId === conversationId,
        );
      if (!citation) return null;
      return {
        id: citation.id,
        kind: "source",
        title: citation.title,
        subtitle: citation.source,
        data: citation,
      };
    }

    if (ref.kind === "file") {
      const path = ref.path || ref.relativePath || ref.title;
      const file: WorkspaceFileReference = {
        id: ref.id,
        path,
        relativePath: ref.relativePath || path,
        projectId: ref.projectId ?? null,
        projectName: ref.projectName ?? null,
      };
      return {
        id: ref.id,
        kind: "file",
        title: ref.title,
        subtitle: ref.subtitle,
        data: file,
      };
    }

    if (ref.kind === "skill") {
      const skill =
        useSkillsStore.getState().skills.find((candidate) => candidate.id === ref.id) ??
        createFallbackSkillManifest(ref);
      return {
        id: ref.id,
        kind: "skill",
        title: ref.title || skill.name,
        subtitle: ref.subtitle,
        data: skill,
      };
    }

    if (ref.kind === "plan-node") {
      const planNode =
        appState.planNodes.find((candidate) => candidate.id === ref.id) ??
        ({
          id: ref.id,
          title: ref.title,
          description: ref.subtitle,
          type: "task",
          status: "pending",
          dependencies: [],
        } satisfies PlanNode);
      return {
        id: ref.id,
        kind: "plan-node",
        title: ref.title || planNode.title,
        subtitle: ref.subtitle,
        data: planNode,
      };
    }

    const branch =
      appState.predictedBranches.find((candidate) => candidate.id === ref.id) ??
      ({
        id: ref.id,
        name: ref.title,
        color: "#64748b",
        parentBranch: null,
        projectId: ref.projectId ?? "",
        taskIds: [],
        status: "pending",
      } satisfies PredictedBranch);
    return {
      id: ref.id,
      kind: "predicted-branch",
      title: ref.title || branch.name,
      subtitle: ref.subtitle,
      data: branch,
    };
  };

  const restoreComposerContextRefsFromPersisted = (
    conversationId: string,
    persistedRefs: PersistedContextReference[],
  ): ContextReference[] => {
    const seen = new Set<string>();
    return persistedRefs
      .map((ref) => rebuildComposerContextRef(conversationId, ref))
      .filter((ref): ref is ContextReference => {
        if (!ref) return false;
        const key = `${ref.kind}:${ref.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  };

  const restoreComposerDraftContextRefs = (
    contextKey: string,
    persistedRefs: PersistedContextReference[],
  ): ContextReference[] => {
    const conversationId = contextKey.startsWith("conversation:")
      ? contextKey.slice("conversation:".length)
      : "";
    const seen = new Set<string>();
    return persistedRefs
      .map((ref) => {
        const restored = rebuildComposerContextRef(conversationId, ref);
        if (restored || ref.kind !== "source") return restored;
        const source: Citation = {
          id: ref.id,
          type: "source_passage",
          scope: "source",
          source: ref.sourceLabel ?? ref.subtitle ?? ref.title,
          title: ref.title,
          snippet: ref.snippet,
          content: ref.snippet,
          messageId: "",
          conversationId,
          timestamp: "",
          url: ref.url,
        };
        return {
          id: ref.id,
          kind: "source" as const,
          title: ref.title,
          subtitle: ref.subtitle,
          data: source,
        };
      })
      .filter((ref): ref is ContextReference => {
        if (!ref) return false;
        const key = `${ref.kind}:${ref.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  };

  const serializeComposerDrafts = (
    draftsByContextKey: Record<string, ComposerDraft>,
  ): Record<string, PersistedComposerDraft> =>
    Object.fromEntries(
      Object.entries(draftsByContextKey).map(([contextKey, draft]) => [
        contextKey,
        {
          text: draft.text,
          images: draft.images.map((image) => ({ ...image })),
          contextRefs: persistableContextRefs(draft.contextRefs) ?? [],
        },
      ]),
    );

  const persistComposerDrafts = (
    draftsByContextKey: Record<string, ComposerDraft>,
  ): void => {
    const removedKeys = Object.keys(get().composerDraftsByContextKey)
      .filter(key => !Object.hasOwn(draftsByContextKey, key));
    void saveComposerDraftsToStorage(serializeComposerDrafts(draftsByContextKey), removedKeys);
  };

  const restorePersistedComposerDrafts = (
    visibleConversations: Conversation[],
    archivedConversationIds: ReadonlySet<string>,
    pruneMissingConversations = true,
  ): Record<string, ComposerDraft> => {
    const visibleConversationIds = new Set(
      visibleConversations.map((conversation) => conversation.id),
    );
    const restored = Object.fromEntries(
      Object.entries(loadComposerDraftsFromStorage()).flatMap(
        ([contextKey, draft]) => {
          if (contextKey.startsWith("conversation:")) {
            const conversationId = contextKey.slice("conversation:".length);
            if (
              (pruneMissingConversations && !visibleConversationIds.has(conversationId) &&
                // A plan recreates its pending conversation with the same id when reopened.
                !conversationId.startsWith(PENDING_ARCHITECT_CONVERSATION_PREFIX)) ||
              archivedConversationIds.has(conversationId)
            ) {
              return [];
            }
          }
          return [[
            contextKey,
            {
              text: draft.text,
              images: draft.images.map((image) => ({ ...image })),
              contextRefs: restoreComposerDraftContextRefs(
                contextKey,
                draft.contextRefs,
              ),
            },
          ]];
        },
      ),
    ) as Record<string, ComposerDraft>;
    persistComposerDrafts(restored);
    return restored;
  };

  const discardComposerDraftsForConversationIds = (
    conversationIds: readonly string[],
  ): void => {
    if (conversationIds.length === 0) return;
    set((state) => {
      const next = { ...state.composerDraftsByContextKey };
      const conversationIdSet = new Set(conversationIds);
      const removedTaskIds = new Set(
        state.conversations
          .filter((conversation) => conversationIdSet.has(conversation.id))
          .map((conversation) => conversation.task_id)
          .filter((taskId): taskId is string => Boolean(taskId)),
      );
      let changed = false;
      conversationIds.forEach((conversationId) => {
        const contextKey = `conversation:${conversationId}`;
        if (contextKey in next) {
          delete next[contextKey];
          changed = true;
        }
      });
      Object.keys(next).forEach((contextKey) => {
        if (!contextKey.startsWith("context:Implement::")) return;
        const taskId = contextKey.slice(contextKey.lastIndexOf("::") + 2);
        if (!removedTaskIds.has(taskId)) return;
        delete next[contextKey];
        changed = true;
      });
      if (!changed && !conversationIds.some(id => id in state.pendingComposerDraftByConversationId)) return state;
      persistComposerDrafts(next);
      return { composerDraftsByContextKey: next,
        pendingComposerDraftByConversationId: Object.fromEntries(Object.entries(state.pendingComposerDraftByConversationId)
          .filter(([id]) => !conversationIdSet.has(id))),
      };
    });
  };

  const enqueueToolboxPersistence = (
    conversationId: string,
    operation: () => Promise<void>,
  ): Promise<void> => {
    const previous = toolboxPersistenceTailsByConversationId.get(conversationId);
    const persistence = (previous ? previous.catch(() => undefined) : Promise.resolve())
      .then(operation);
    toolboxPersistenceTailsByConversationId.set(conversationId, persistence);
    void persistence.then(
      () => {
        if (toolboxPersistenceTailsByConversationId.get(conversationId) === persistence) {
          toolboxPersistenceTailsByConversationId.delete(conversationId);
        }
      },
      () => {
        if (toolboxPersistenceTailsByConversationId.get(conversationId) === persistence) {
          toolboxPersistenceTailsByConversationId.delete(conversationId);
        }
      },
    );
    return persistence;
  };

  const waitForToolboxPersistence = async (conversationId: string): Promise<void> => {
    while (true) {
      const pending = toolboxPersistenceTailsByConversationId.get(conversationId);
      if (!pending) return;
      await pending.catch(() => undefined);
    }
  };

  const persistComposerContextRefsForConversation = (
    conversationId: string | null | undefined,
    refs: ContextReference[],
  ): void => {
    if (!conversationId || !tauriIpc.isTauriAvailable()) return;
    // A pending plan conversation has no database row; its composer draft keeps these refs.
    if (pendingArchitectConversationDetailsById.has(conversationId)) return;

    const persistedRefs = persistableContextRefs(refs) ?? [];
    const persistence = enqueueToolboxPersistence(conversationId, async () => {
      if (persistedRefs.length === 0) {
        if (typeof tauriIpc.deleteConversationToolboxState === "function") {
          await tauriIpc.deleteConversationToolboxState(conversationId);
        }
        return;
      }
      if (typeof tauriIpc.upsertConversationToolboxState === "function") {
        await tauriIpc.upsertConversationToolboxState({
          conversation_id: conversationId,
          composer_context_refs_json: JSON.stringify(persistedRefs),
          timestamp: new Date().toISOString(),
        });
      }
    });

    void persistence.catch((error) => {
      console.warn("[chat] Failed to persist toolbox state:", error);
    });
  };

  const clearComposerContextRefsIfRevisionMatches = (
    conversationId: string,
    expectedRevision: number,
  ): void => {
    if (composerContextRefsRevision !== expectedRevision) {
      return;
    }
    composerContextRefsRevision += 1;
    if (get().selectedConversationId === conversationId) {
      set({ composerContextRefs: [] });
    }
    persistComposerContextRefsForConversation(
      conversationId,
      [],
    );
  };

  const deleteConversationToolboxStateIfAvailable = async (
    conversationId: string,
  ): Promise<void> => {
    if (!tauriIpc.isTauriAvailable()) return;
    if (typeof tauriIpc.deleteConversationToolboxState !== "function") return;
    await enqueueToolboxPersistence(conversationId, () =>
      tauriIpc.deleteConversationToolboxState(conversationId),
    );
  };

  const beginStandaloneConversationDeletionSaga = async (
    conversationId: string,
  ): Promise<string> => {
    const now = new Date().toISOString();
    const saga: LinkedConversationDeletionSaga = {
      ownerType: "conversation",
      ownerId: conversationId,
      conversationId,
      phase: "task_deleted",
      createdAt: now,
      updatedAt: now,
    };
    await startLinkedConversationDeletionSaga(saga);
    return getLinkedDeletionSagaGeneration(saga);
  };

  const completeStandaloneConversationDeletionSaga = async (
    conversationId: string,
    generation: string,
  ): Promise<void> => {
    await removeLinkedConversationDeletionSaga(
      "conversation",
      conversationId,
      undefined,
      generation,
    );
  };

  const hydrateConversationToolboxStateIfAvailable = async (
    conversationId: string,
    lifecycle?: LifecycleContext,
  ): Promise<void> => {
    lifecycle?.assertActive();
    if (!tauriIpc.isTauriAvailable()) {
      return;
    }
    if (typeof tauriIpc.getConversationToolboxState !== "function") {
      return;
    }
    // Nothing is stored for a pending plan conversation: reading would clear the
    // chips the composer restored from its draft.
    if (pendingArchitectConversationDetailsById.has(conversationId)) return;
    try {
      await waitForToolboxPersistence(conversationId);
      lifecycle?.assertActive();
      const revisionBeforeRead = composerContextRefsRevision;
      const record = await tauriIpc.getConversationToolboxState(conversationId);
      lifecycle?.assertActive();
      if (
        get().selectedConversationId !== conversationId ||
        composerContextRefsRevision !== revisionBeforeRead
      ) {
        return;
      }
      const persistedRefs = parsePersistedContextRefsJson(
        record?.composer_context_refs_json,
      );
      const composerContextRefs = restoreComposerContextRefsFromPersisted(
        conversationId,
        persistedRefs,
      );
      composerContextRefsRevision += 1;
      set({ composerContextRefs });
    } catch (error) {
      lifecycle?.assertActive();
      console.warn("[chat] Failed to hydrate toolbox state:", error);
    }
  };

  const toRepositoryInstructionDiagnosticSource = (
    source: tauriIpc.RepositoryInstructionSourceDto,
  ): RepositoryInstructionDiagnosticSource => ({
    projectId: source.projectId,
    projectName: source.projectName,
    sourcePath: source.sourcePath,
    relativePath: source.relativePath,
    depth: source.depth,
    sizeBytes: source.sizeBytes,
  });

  const messagePreparationPorts: ChatMessagePreparationPorts = {
    app: () => useAppStore.getState(),
    skills: () => useSkillsStore.getState(),
    executionContext: resolveConversationExecutionContext,
    loadRiskLevel: loadToolRiskLevelPreference,
    repositoryInstructions: (executionContext, getProject) => loadRepositoryInstructionContext(
      resolveRepositoryInstructionProjects({ executionContext, getProject }),
    ),
    contextCitations: id => useCitationsStore.getState().getConversationContextCitations(id).filter(item => !item.source.startsWith("macro-system-artifact:")),
    sourceCitations: id => useCitationsStore.getState().getConversationSourceCitations(id),
    orderedMessages: getOrderedConversationMessages,
    composerContextRefs: () => get().composerContextRefs,
    messageImages: () => get().messageImagesByMessageId,
    loadModePrompt: mode => loadPreference<string>(MODE_PROMPT_KEYS_BY_MODE[mode]),
    internalAgentProfilePromptKey: getInternalAgentProfilePromptPreferenceKey,
    loadPrompt: key => loadPreference<string>(key),
    conversationTaskId: id => get().conversations.find(conversation => conversation.id === id)?.task_id,
    task: id => useTaskStore.getState().getTaskById(id),
    previousAssistantContext: id => assistantTurnContextByMessageId.get(id),
    standaloneTaskInstruction: buildStandaloneImplementSystemInstruction,
    taskArtifactContext: (task, allowWrites) => buildTaskArtifactContextBlock({ task, getPlan: getArchitectPlan, allowWrites }),
    architectPlanInstructions: async (plan) => {
      if (!demoWorkflowJourney) return ["Design the blueprint attached to this conversation. Read agsdl_get and its guide, then read the project files you need. Submit an ordered file_operations batch with blueprint_id and revision. Write Macro settings through macro_settings. Review the file-local diagnostics after saving. Use agsdl_save_version only when the user asks to freeze a version, with the exact current revision from agsdl_get. For downloads, call agsdl_download and let Macro show the card. Do not create a version merely because the user asks for a download."];
      const { buildArchitectPlanInstructions } = await import("./chat/chatArchitectPlanPrompt");
      return buildArchitectPlanInstructions(plan);
    },
  };

  const prepareMessagesForRequest = async (
    conversationId: string,
    allowedToolIds: string[],
    internalAgentProfile?: InternalAgentProfile | null,
    modeAtSend?: AppMode,
    agentTypeAtSend?: AgentType | null,
    messageWithImagesId?: string,
    skillPermissionSnapshot?: SkillPermissionSnapshot | null,
    executionContextOverride?: ProjectExecutionContext,
    riskLevelOverride?: ToolRiskLevel,
    architectPlanOverride?: ArchitectPlanRecord | null,
  ) => {
    // Admission precedes the shared preparer's image/codec copies. Its callers
    // transfer this owner to the stream or release it after physical completion.
    const available = get().messageImagesByMessageId;
    const history = getOrderedConversationMessages(conversationId);
    const messageIds = new Set(history.map(message => message.id));
    const admitted = await prepareArchiveImages(Object.fromEntries(
      Object.entries(available).filter(([id]) => messageIds.has(id)),
    ), undefined, history);
    let context: Awaited<ReturnType<typeof prepareArchiveContext>>;
    try { context = await prepareArchiveContext(history); }
    catch (error) { admitted.release(); throw error; }
    const hasArchiveResources = context.text.size > 0 ||
      Object.values(admitted.images).some(attachments => attachments.some(isArchiveImage));
    const resources = hasArchiveResources
      ? ownArchiveRequestResources(() => { context.release(); admitted.release(); })
      : undefined;
    try {
      const prepared = await prepareChatMessages({
        conversationId, allowedToolIds, internalAgentProfile, modeAtSend, agentTypeAtSend,
        messageWithImagesId, skillPermissionSnapshot, executionContextOverride,
        riskLevelOverride, architectPlanOverride,
      }, {
        ...messagePreparationPorts,
        messageImages: () => admitted.images,
        archiveContext: id => context.text.get(id) ?? [],
        orderedMessages: id => {
          const excluded = queueRuntime?.excludedDirectionMessageIds(id, messageWithImagesId);
          return getOrderedConversationMessages(id).filter(message => !excluded?.has(message.id));
        },
      });
      return { ...prepared, resources };
    } catch (error) {
      resources?.release();
      throw error;
    }
  };

  const buildLiveStreamDiagnosticsPayload = (
    liveEstimate: LiveStreamContextEstimate,
  ): LiveStreamDiagnosticsPayload | null => {
    const baseline = liveEstimate.baseline;
    if (!baseline) {
      return null;
    }

    const [systemMessageCandidate, ...payloadMessages] =
      baseline.messagesForRequest.map(cloneStreamMessage);
    const systemMessage =
      typeof systemMessageCandidate?.content === "string"
        ? systemMessageCandidate.content
        : "";
    const liveContent = liveEstimate.visibleContent;
    const modelContent = sanitizeAssistantContentForModel(liveContent);
    const providerInputItems =
      cloneProviderInputItems(liveEstimate.providerInputItems) ??
      buildProviderInputItemsFromContent("assistant", modelContent);
    const livePreparedMessage: StreamMessage = {
      role: "assistant",
      content: modelContent,
      ...(providerInputItems ? { provider_input_items: providerInputItems } : {}),
      ...(liveEstimate.providerTurnState
        ? { provider_turn_state: liveEstimate.providerTurnState }
        : {}),
    };
    const preparedMessages = [...payloadMessages, livePreparedMessage];

    let didUpdateAssistantMessage = false;
    const orderedMessages = baseline.orderedMessages.map((message) => {
      if (message.id !== liveEstimate.assistantMessageId) {
        return cloneChatMessageForDiagnostics(message);
      }
      didUpdateAssistantMessage = true;
      return {
        ...cloneChatMessageForDiagnostics(message),
        content: liveContent,
        tool_traces: liveEstimate.toolTraces.map((trace) => ({ ...trace })),
        hidden_context: liveEstimate.hiddenContext,
        provider_input_items: providerInputItems,
        provider_turn_state:
          liveEstimate.providerTurnState ?? message.provider_turn_state,
      };
    });

    if (!didUpdateAssistantMessage) {
      orderedMessages.push({
        id: liveEstimate.assistantMessageId,
        task_id: "",
        conversation_id: baseline.conversationId,
        role: "assistant",
        content: liveContent,
        timestamp: liveEstimate.updatedAt,
        tool_traces: liveEstimate.toolTraces.map((trace) => ({ ...trace })),
        hidden_context: liveEstimate.hiddenContext,
        provider_input_items: providerInputItems,
        provider_turn_state: liveEstimate.providerTurnState,
      });
    }

    return {
      systemMessage,
      preparedMessages,
      orderedMessages,
      citations: baseline.citations.map(cloneCitationForDiagnostics),
      baseline,
    };
  };

  const liveStreamBaselineHasCompaction = (
    baseline: StreamContextDiagnosticsBaseline,
  ): boolean =>
    baseline.messagesForRequest.some(
      (message) =>
        message.role === "system" &&
        typeof message.content === "string" &&
        message.content.includes(COMPACTED_CONVERSATION_STATE_MARKER),
    );

  const isProviderRuntimeError = (runtime: ConversationRuntimeState): boolean =>
    runtime.lastErrorOrigin === "provider" ||
    runtime.lastErrorDisplayTarget === "transcript";

  const publishConversationContextDiagnostics = (
    conversationId: string,
    diagnostics: ConversationContextDiagnostics,
  ) => {
    set((state) => ({
      contextDiagnosticsByConversationId: {
        ...state.contextDiagnosticsByConversationId,
        [conversationId]: diagnostics,
      },
    }));
  };

  const markConversationContextDiagnosticsEstimating = (
    conversationId: string,
  ) => {
    set((state) => {
      const previous = state.contextDiagnosticsByConversationId[conversationId];
      return {
        contextDiagnosticsByConversationId: {
          ...state.contextDiagnosticsByConversationId,
          [conversationId]: {
            status: "estimating",
            source: "full",
            conversationId,
            updatedAt: new Date().toISOString(),
            providerId: previous?.providerId,
            providerType: previous?.providerType,
            modelId: previous?.modelId,
            modelContextWindowTokens: previous?.modelContextWindowTokens,
            previousModelContextWindowTokens:
              previous?.previousModelContextWindowTokens,
            modelContextWindowShrank: previous?.modelContextWindowShrank,
            marginTokens: previous?.marginTokens,
            phase: previous?.phase,
            decision: previous?.decision,
            compactionPass: previous?.compactionPass,
            summaryFormatVersion: previous?.summaryFormatVersion,
            summarySource: previous?.summarySource,
            footprintBefore: previous?.footprintBefore,
            footprintAfter: previous?.footprintAfter,
            repositoryInstructionSources:
              previous?.repositoryInstructionSources?.map((source) => ({
                ...source,
              })),
            repositoryInstructionIssues:
              previous?.repositoryInstructionIssues?.map((issue) => ({
                ...issue,
              })),
            ratio: previous?.ratio ?? 0,
            usableRatio: previous?.usableRatio ?? 0,
            isHardStop: previous?.isHardStop ?? false,
            counts: previous?.counts ?? EMPTY_CONTEXT_DIAGNOSTICS_COUNTS,
            breakdown: previous?.breakdown ?? [],
            topContributors: previous?.topContributors ?? [],
          },
        },
      };
    });
  };

  const resolveContextDiagnosticsProviderContext = (
    providerContext?: ConversationContextDiagnosticsProviderContext,
  ): ConversationContextDiagnosticsProviderContext => {
    const providerState = useProviderStore.getState();
    const providerId =
      providerContext?.providerId ?? providerState.selectedProviderId;
    const modelId = providerContext?.modelId ?? providerState.selectedModelId;
    if (!providerId || !modelId) {
      throw buildSendError("Select a provider and model to inspect context.");
    }

    const configuredProvider = providerState.providerConfigs.find(
      (provider) => provider.id === providerId,
    );
    const providerType =
      providerContext?.providerType ?? configuredProvider?.providerType;
    if (!providerType) {
      throw buildSendError("Provider configuration not found.");
    }

    return {
      providerId,
      providerType,
      baseUrl: providerContext?.baseUrl ?? configuredProvider?.baseUrl ?? "",
      modelId,
    };
  };

  const isLiveStreamEstimateCurrent = (
    conversationId: string,
    liveEstimate: Pick<LiveStreamContextEstimate, 'sessionId' | 'assistantMessageId' | 'version'>,
  ): boolean => {
    const runtime = getConversationRuntimeSnapshot(
      get().conversationRuntimeById,
      conversationId,
    );
    const current =
      get().liveStreamContextEstimatesByConversationId[conversationId];
    return (
      runtime.phase === "streaming" &&
      runtime.sessionId === liveEstimate.sessionId &&
      runtime.assistantMessageId === liveEstimate.assistantMessageId &&
      current?.sessionId === liveEstimate.sessionId &&
      current.assistantMessageId === liveEstimate.assistantMessageId &&
      current.version === liveEstimate.version
    );
  };

  const resolveActiveLiveStreamDiagnosticsPayload = (
    conversationId: string,
  ): {
    runtime: ConversationRuntimeState;
    liveEstimate: LiveStreamContextEstimate;
    payload: LiveStreamDiagnosticsPayload;
  } | null => {
    const runtime = getConversationRuntimeSnapshot(
      get().conversationRuntimeById,
      conversationId,
    );
    const liveEstimate =
      get().liveStreamContextEstimatesByConversationId[conversationId];
    if (
      !liveEstimate ||
      !liveEstimate.baseline ||
      runtime.phase !== "streaming" ||
      runtime.sessionId !== liveEstimate.sessionId ||
      runtime.assistantMessageId !== liveEstimate.assistantMessageId ||
      liveEstimate.baseline.sessionId !== liveEstimate.sessionId ||
      liveEstimate.baseline.assistantMessageId !==
        liveEstimate.assistantMessageId
    ) {
      return null;
    }

    const payload = buildLiveStreamDiagnosticsPayload(liveEstimate);
    if (!payload) {
      return null;
    }

    return { runtime, liveEstimate, payload };
  };

  const buildLiveStreamContextDiagnostics = async (
    conversationId: string,
  ): Promise<{
    liveEstimate: Pick<LiveStreamContextEstimate, 'sessionId' | 'assistantMessageId' | 'version'>;
    diagnostics: ConversationContextDiagnostics;
  } | null> => {
    const liveContext = resolveActiveLiveStreamDiagnosticsPayload(conversationId);
    if (!liveContext) {
      return null;
    }
    const { liveEstimate, payload, runtime } = liveContext;
    const resources = payload.baseline.resources?.retain();
    try {
    const budgetPolicy = await loadContextBudgetPolicy();
    if (!isLiveStreamEstimateCurrent(conversationId, liveEstimate)) {
      return null;
    }

    const estimateSerializedPayloadTokens = (messages: StreamMessage[]) =>
      estimateSerializedPayloadTokensForProvider({
        messages,
        providerType: payload.baseline.providerType,
        providerId: payload.baseline.providerId,
        baseUrl: payload.baseline.baseUrl,
        modelId: payload.baseline.modelId,
      });
    const preparedMessagesForContext = normalizeMessagesForProviderContext(
      payload.baseline.providerType,
      payload.preparedMessages,
    );
    const footprint = estimateConversationFootprint({
      systemMessage: payload.systemMessage,
      preparedMessages: preparedMessagesForContext,
      orderedMessages: payload.orderedMessages,
      citations: payload.citations,
      toolDefinitions: payload.baseline.toolDefinitions,
      modelContextWindowTokens: payload.baseline.modelContextWindowTokens,
      inputLimitTokens: payload.baseline.inputLimitTokens,
      outputLimitTokens: payload.baseline.outputLimitTokens,
      contextLimitSource: payload.baseline.contextLimitSource,
      isContextLimitAuthoritative: payload.baseline.isContextLimitAuthoritative,
      contextLimitConfidence: payload.baseline.contextLimitConfidence,
      contextLimitWarning: payload.baseline.contextLimitWarning,
      providerType: payload.baseline.providerType,
      providerId: payload.baseline.providerId,
      baseUrl: payload.baseline.baseUrl,
      modelId: payload.baseline.modelId,
      estimateSerializedPayloadTokens,
      countProviderInputItems: shouldCountProviderInputItemsForContext(
        payload.baseline.providerType,
      ),
      mode: "blocking",
      budgetPolicy,
    });
    const hasCompactedPayload = liveStreamBaselineHasCompaction(payload.baseline);
    const phase: ConversationContextDiagnostics["phase"] =
      isProviderRuntimeError(runtime)
        ? "provider_error"
        : footprint.isHardStop
          ? "too_large"
          : isBlockableContextOverUsableBudget(footprint)
            ? "needs_manual_compaction"
          : hasCompactedPayload
            ? "compacted"
            : "idle";

    return {
      liveEstimate: { sessionId: liveEstimate.sessionId, assistantMessageId: liveEstimate.assistantMessageId, version: liveEstimate.version },
      diagnostics: buildContextDiagnosticsFromFootprint({
        conversationId,
        providerId: payload.baseline.providerId,
        providerType: payload.baseline.providerType,
        modelId: payload.baseline.modelId,
        status: "ready",
        source: "live_stream",
        phase,
        decision: footprint.isHardStop
          ? "hard_stop"
          : payload.baseline.compactionDecision ?? "send",
        footprintAfter: footprint,
        orderedMessages: payload.orderedMessages,
        preparedMessages: preparedMessagesForContext,
        citations: payload.citations,
        repositoryInstructionSources:
          payload.baseline.repositoryInstructionSources,
        repositoryInstructionIssues: payload.baseline.repositoryInstructionIssues,
      }),
    };
    } finally { resources?.release(); }
  };

  const recalcConversation = (
    conversationId: string,
    messages: ChatMessage[],
    updatedAt?: string,
  ) => {
    const conversationMessages =
      indexMessagesByConversation(messages)[conversationId] ?? [];
    const lastMessage = conversationMessages[conversationMessages.length - 1];
    return {
      message_count: conversationMessages.length,
      last_message: lastMessage?.content ?? "",
      updated_at: updatedAt ?? new Date().toISOString(),
    };
  };

  const getConversationGroupId = (
    conversation: Conversation,
  ): string | null => {
    if (conversation.group_id) {
      return conversation.group_id;
    }

    return (
      getProjectGroupByProjectId(
        useAppStore.getState().projectGroups,
        conversation.project_id,
      )?.id ?? null
    );
  };

  const getConversationScopeMode = (conversation: Conversation): AppMode => {
    if (
      conversation.scope_mode === "Architect" ||
      conversation.scope_mode === "Implement" ||
      conversation.scope_mode === "Chat"
    ) {
      return conversation.scope_mode;
    }

    if (conversation.task_id) {
      return "Implement";
    }

    if (conversation.group_id || conversation.project_id) {
      return "Architect";
    }

    return "Chat";
  };

  const isConversationAllowedForMode = (
    conversation: Conversation,
    mode: AppMode,
    selectedGroupId: string | null,
    selectedProjectId: string | null,
    selectedTaskId: string | null,
  ): boolean => {
    if (getConversationScopeMode(conversation) !== mode) {
      return false;
    }

    if (mode === "Chat") {
      return true;
    }

    if (mode === "Architect") {
      if (!demoWorkflowJourney) {
        const { draft } = useArchitectLibraryStore.getState();
        return draft?.conversationId === conversation.id && !conversation.task_id;
      }
      if (!selectedGroupId && !selectedProjectId) {
        return false;
      }

      if (selectedGroupId) {
        return (
          getConversationGroupId(conversation) === selectedGroupId &&
          !conversation.task_id
        );
      }
      if (selectedProjectId) {
        return (
          conversation.project_id === selectedProjectId && !conversation.task_id
        );
      }
      return !conversation.task_id;
    }

    if (mode === "Implement") {
      if (!selectedTaskId) {
        return !conversation.task_id;
      }
      const tasks = useTaskStore.getState().tasks;
      const selectedTask = resolveTaskReference(tasks, selectedTaskId);
      return Boolean(selectedTask && taskReferenceMatches(tasks, selectedTask, conversation.task_id));
    }

    return false;
  };

  const getFallbackConversationIdForMode = (
    conversations: Conversation[],
    mode: AppMode,
    selectedGroupId: string | null,
    selectedProjectId: string | null,
    selectedTaskId: string | null,
    excludedConversationIds: ReadonlySet<string> = EMPTY_STRING_SET,
  ): string | null => {
    const scoped = conversations
      .filter((conversation) =>
        !excludedConversationIds.has(conversation.id) &&
        isConversationAllowedForMode(
          conversation,
          mode,
          selectedGroupId,
          selectedProjectId,
          selectedTaskId,
        ),
      )
      .sort(
        (a, b) =>
          new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
      );

    return scoped[0]?.id ?? null;
  };

  const getLatestConversationForTask = (
    taskId: string,
    conversations: Conversation[] = get().conversations,
  ): Conversation | null => {
    const tasks = useTaskStore.getState().tasks;
    const task = resolveTaskReference(tasks, taskId);
    if (!task) return null;
    return conversations
      .filter(
        (conversation) =>
          getConversationScopeMode(conversation) === "Implement" &&
          taskReferenceMatches(tasks, task, conversation.task_id),
      )
      .sort(
        (a, b) =>
          new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
      )[0] ?? null;
  };

  type ConversationRemovalSnapshot = Pick<
    ChatStore,
    | "conversations"
    | "messages"
    | "messagesByConversationId"
    | "messageIndexById"
    | "messageLoadStatusByConversationId"
    | "contextDiagnosticsByConversationId"
    | "liveStreamContextEstimatesByConversationId"
    | "messageImagesByMessageId"
    | "questionnaireDraftsByConversationId"
    | "pendingToolApprovalByConversationId"
    | "conversationApprovalGrantsByConversationId"
    | "skillTurnFeedbackByMessageId"
    | "conversationRuntimeById"
    | "selectedConversationId"
    | "selectedConversationIdsByMode"
  >;

  const buildConversationRemovalState = (
    state: ConversationRemovalSnapshot,
    conversationIds: string[],
  ): ConversationRemovalSnapshot => {
    const idsToRemove = new Set(conversationIds);
    const appState = useAppStore.getState();
    const nextConversations = state.conversations.filter(
      (conversation) => !idsToRemove.has(conversation.id),
    );
    const nextMessages = state.messages.filter(
      (message) => !idsToRemove.has(message.conversation_id),
    );
    const remainingMessageIds = new Set(
      nextMessages.map((message) => message.id),
    );
    const nextImages = Object.fromEntries(
      Object.entries(state.messageImagesByMessageId).filter(([messageId]) =>
        remainingMessageIds.has(messageId),
      ),
    );
    persistMessageImageCache(nextImages);
    const nextQuestionnaireDrafts = clearQuestionnaireDraftsForConversations(
      state.questionnaireDraftsByConversationId,
      conversationIds,
    );
    saveQuestionnaireDraftsToStorage(nextQuestionnaireDrafts);
    const nextPendingToolApprovals = Object.fromEntries(
      Object.entries(state.pendingToolApprovalByConversationId).filter(
        ([conversationId]) => !idsToRemove.has(conversationId),
      ),
    );
    const nextConversationApprovalGrants = Object.fromEntries(
      Object.entries(state.conversationApprovalGrantsByConversationId).filter(
        ([conversationId]) => !idsToRemove.has(conversationId),
      ),
    );
    const nextSkillTurnFeedback = Object.fromEntries(
      Object.entries(state.skillTurnFeedbackByMessageId).filter(([messageId]) =>
        remainingMessageIds.has(messageId),
      ),
    );
    const nextMessageLoadStatusByConversationId = Object.fromEntries(
      Object.entries(state.messageLoadStatusByConversationId).filter(
        ([conversationId]) => !idsToRemove.has(conversationId),
      ),
    );
    const nextContextDiagnosticsByConversationId = Object.fromEntries(
      Object.entries(state.contextDiagnosticsByConversationId).filter(
        ([conversationId]) => !idsToRemove.has(conversationId),
      ),
    );
    const nextLiveStreamContextEstimatesByConversationId = Object.fromEntries(
      Object.entries(state.liveStreamContextEstimatesByConversationId).filter(
        ([conversationId]) => !idsToRemove.has(conversationId),
      ),
    );

    const nextByMode = { ...state.selectedConversationIdsByMode };
    (Object.keys(nextByMode) as AppMode[]).forEach((modeKey) => {
      if (nextByMode[modeKey] && idsToRemove.has(nextByMode[modeKey]!)) {
        nextByMode[modeKey] = null;
      }
    });

    const fallbackForCurrentMode = getFallbackConversationIdForMode(
      nextConversations,
      appState.mode,
      appState.selectedGroupId,
      appState.selectedProjectId,
      appState.selectedTaskId,
    );

    const nextSelectedConversationId =
      state.selectedConversationId &&
      idsToRemove.has(state.selectedConversationId)
        ? fallbackForCurrentMode
        : state.selectedConversationId;

    nextByMode[appState.mode] =
      nextSelectedConversationId &&
      nextConversations.some(
        (conversation) => conversation.id === nextSelectedConversationId,
      )
        ? nextSelectedConversationId
        : fallbackForCurrentMode;

    const nextConversationRuntimeById = Object.fromEntries(
      Object.entries(state.conversationRuntimeById).filter(
        ([conversationId]) => !idsToRemove.has(conversationId),
      ),
    );

    return {
      conversations: nextConversations,
      ...buildMessageState(nextMessages),
      messageLoadStatusByConversationId: nextMessageLoadStatusByConversationId,
      contextDiagnosticsByConversationId: nextContextDiagnosticsByConversationId,
      liveStreamContextEstimatesByConversationId:
        nextLiveStreamContextEstimatesByConversationId,
      messageImagesByMessageId: nextImages,
      questionnaireDraftsByConversationId: nextQuestionnaireDrafts,
      pendingToolApprovalByConversationId: nextPendingToolApprovals,
      conversationApprovalGrantsByConversationId:
        nextConversationApprovalGrants,
      skillTurnFeedbackByMessageId: nextSkillTurnFeedback,
      conversationRuntimeById: nextConversationRuntimeById,
      ...buildLegacyStreamingFlags({
        conversationRuntimeById: nextConversationRuntimeById,
        selectedConversationId: nextSelectedConversationId,
      }),
      selectedConversationId: nextSelectedConversationId,
      selectedConversationIdsByMode: nextByMode,
    };
  };

  const applyLocalConversationRemoval = async (conversationIds: string[]) => {
    if (conversationIds.length === 0) {
      return;
    }
    await queueRuntime?.remove(conversationIds);
    discardComposerDraftsForConversationIds(conversationIds);
    for (const id of conversationIds) await drainComposerDraftWrites(id);
    for (const copy of readUnsavedAssistantResponsesFromStorage().filter(message => conversationIds.includes(message.conversation_id))) {
      await discardChatResponseCopy(copy, () => removeUnsavedAssistantResponseFromStorage(copy.id));
    }
    clearPendingArchitectConversationsForConversationIds(conversationIds);
    clearGitStageCommitChallengesForConversations(conversationIds);
    clearAssistantTurnContextsForConversations(conversationIds);
    conversationIds.forEach((conversationId) => {
      clearConversationSecurityState(conversationId);
      cancelLiveContextDiagnosticsRefreshSchedule(conversationId);
    });
    set((state) => buildConversationRemovalState(state, conversationIds));
  };

  const hydrateSelectedConversationAfterRemoval = async (
    removedConversationIds: string[],
  ): Promise<void> => {
    const conversationId = get().selectedConversationId;
    if (!conversationId || removedConversationIds.includes(conversationId)) {
      return;
    }
    const mode = useAppStore.getState().mode;
    await ensureMessagesLoadedForConversation(conversationId);
    await hydrateConversationCitationsIfAvailable(conversationId);
    await hydrateConversationToolboxStateIfAvailable(conversationId);
    await getConversationCompactionState(conversationId);
    await runAiSelectionRestore({
      mode,
      conversationId,
      activeContextKey: get().activeContextKey,
      shouldShowResolving: true,
    });
  };

  const getAllowedToolIdsForCurrentMode = async (
    internalAgentProfile?: InternalAgentProfile | null,
    modeOverride?: AppMode,
    agentTypeOverride?: AgentType | null,
    providerSnapshot?: {
      supportsNativeToolCalling: boolean;
      providerConfig: NonNullable<
        ReturnType<typeof useProviderStore.getState>["providerConfigs"][number]
      >;
      modelId: string;
    },
    riskLevelOverride?: ToolRiskLevel,
    projectIdOverride?: string | null,
  ): Promise<string[]> => {
    if (
      providerSnapshot
        ? !providerSnapshot.supportsNativeToolCalling
        : !useProviderStore.getState().selectedSupportsNativeToolCalling()
    ) {
      return [];
    }

    const riskLevel = riskLevelOverride ?? await loadToolRiskLevelPreference();
    const providerState = useProviderStore.getState();
    const selectedProvider =
      providerSnapshot?.providerConfig ??
      providerState.providerConfigs.find(
        (provider) => provider.id === providerState.selectedProviderId,
      );
    const selectedModelId =
      providerSnapshot?.modelId ?? providerState.selectedModelId;
    const strategyFilterForSelectedProvider = (toolIds: string[]): string[] =>
      applyEditingStrategyToToolIds(
        toolIds,
        selectedProvider?.providerType,
        selectedModelId,
      );
    const filterForSelectedProvider = (toolIds: string[]): string[] =>
      selectedProvider?.providerType === "copilot"
        ? selectCopilotToolIds(
            strategyFilterForSelectedProvider(toolIds),
          )
        : strategyFilterForSelectedProvider(toolIds);
    const appState = useAppStore.getState();
    const mode = modeOverride ?? appState.mode;
    const activePlanContext = demoWorkflowJourney ? appState.activePlanContext : null;
    const filterStrategyMutationToolsForActivePlan = (toolIds: string[]): string[] => {
      if (
        mode !== "Architect" ||
        !isArchitectPlanStrategyMutationLocked(activePlanContext?.status)
      ) {
        return toolIds;
      }
      return toolIds.filter((toolId) => toolId !== "agsdl_update" && toolId !== "agsdl_save_version");
    };
    const finalizeAllowedToolIds = (toolIds: string[]): string[] => {
      const uniqueToolIds = filterStrategyMutationToolsForActivePlan(
        restrictPreviewTools(Array.from(new Set(toolIds)), previewGrantForTask(appState.selectedTaskId)),
      );
      const providerToolIds = filterForSelectedProvider(uniqueToolIds);
      const filteredToolIds = filterToolIdsForInternalAgentProfile(
        providerToolIds,
        internalAgentProfile,
      );
      // Review must be able to close the task checklist that blocks completion.
      // Retain mode/provider admission above and risk/task restrictions below.
      if (mode === "Implement" && internalAgentProfile === "task_reviewer") {
        for (const toolId of ["task_todo_get", "task_todo_update"]) {
          if (providerToolIds.includes(toolId) && !filteredToolIds.includes(toolId)) {
            filteredToolIds.push(toolId);
          }
        }
      }
      const riskFilteredToolIds = filterDeniedToolIdsForRiskLevel(
        filteredToolIds,
        riskLevel,
        mode,
      );
      const availableToolIds = filterSkillToolsForAvailability(riskFilteredToolIds, {
        tauriAvailable: chatPersistenceAdapters.isTauriAvailable(),
      });

      if (
        internalAgentProfile === "task_reviewer" &&
        uniqueToolIds.includes("apply_patch") &&
        !availableToolIds.includes("apply_patch")
      ) {
        return Array.from(new Set([...availableToolIds, "apply_patch"]));
      }

      return availableToolIds;
    };

    const agentType =
      mode === "Implement"
        ? (agentTypeOverride ?? appState.agentType)
        : null;
    const modePolicy = await getModePolicyForCurrentMode(mode, projectIdOverride);
    const lockedAgentToolIds = LOCKED_AGENT_TOOL_IDS.filter((toolId) =>
      modePolicy.allowedToolIds.includes(toolId),
    );
    const toolsState = useToolsStore.getState();
    const enabledMCPToolIds = selectInjectableMCPToolIds({
      enabledToolIds: toolsState.getEnabledMCPToolIds(),
      supportsNativeToolCalling: true,
      providerType: selectedProvider?.providerType,
      mode,
      agentType,
    });

    if (mode === "Chat") {
      const enabledChatTools = toolsState.getEnabledChatToolIds();
      return finalizeAllowedToolIds(
        [
          ...enabledChatTools.filter((toolId) =>
            modePolicy.allowedToolIds.includes(toolId),
          ),
          ...lockedAgentToolIds,
          ...enabledMCPToolIds,
        ],
      );
    }

    const enabledTools = Object.values(toolsState.internalTools)
      .filter((tool) => toolsState.isToolEnabled(tool.id))
      .map((tool) => tool.id);

    const modeAllowedToolIds =
      mode === "Implement" && agentType
        ? getImplementAgentToolPolicy(agentType).allowedToolIds.filter(
            (toolId) => modePolicy.allowedToolIds.includes(toolId),
          )
        : modePolicy.allowedToolIds;

    return finalizeAllowedToolIds(
      [
        ...enabledTools.filter((toolId) => modeAllowedToolIds.includes(toolId)),
        ...lockedAgentToolIds.filter((toolId) =>
          modeAllowedToolIds.includes(toolId),
        ),
        ...enabledMCPToolIds,
      ],
    );
  };

  const buildGuidedToolRetryPolicy = (params: {
    userContent: string;
    allowedToolIds: string[];
    supportsNativeToolCalling?: boolean;
    fileToolContext: Array<{
      title: string;
      source: string;
      path?: string;
      snippet?: string;
      content?: string;
    }>;
  }) => {
    if (
      !(
        params.supportsNativeToolCalling ??
        useProviderStore.getState().selectedSupportsNativeToolCalling()
      )
    ) {
      return undefined;
    }

    if (
      params.allowedToolIds.includes("question") &&
      userExplicitlyRequestsQuestionTool(params.userContent)
    ) {
      return {
        requiredToolNames: ["question"],
        retrySystemPrompt:
          "The user explicitly asked you to use the question tool. " +
          "If you need clarification, call question instead of asking in plain text. " +
          "Emit exactly one question tool call, then stop and wait for the user questionnaire response.",
        maxRetries: 1,
      };
    }

    if (
      params.fileToolContext.length > 0 &&
      params.allowedToolIds.includes("read_file")
    ) {
      return {
        requiredToolNames: ["read_file"],
        retrySystemPrompt:
          "You must call read_file before answering about attached files or document context. " +
          "Do not summarize, infer, or quote file contents until read_file has been used with the exact file name or path. " +
          "If the filename is ambiguous, say so only after attempting the appropriate tool call.",
        maxRetries: 1,
      };
    }

    return undefined;
  };

  const prepareMetadataMessages = (firstUserContent: string) => [
    {
      role: "system" as const,
      content:
        "Generate concise metadata for this conversation. Return ONLY valid JSON with keys: title, description. " +
        "title: 3-7 words, specific and action-oriented. description: one clear sentence under 180 characters.",
    },
    {
      role: "user" as const,
      content: firstUserContent,
    },
  ];

  const prepareManualFeatureMetadataMessages = (
    taskTitle: string,
    firstUserContent: string,
    unavailableBranchNames: string[] = [],
    selectedTaskKind?: StandaloneTaskKind | null,
  ) => {
    const unavailableBranchSummary =
      unavailableBranchNames.length > 0
        ? ` These branch names are already taken and must not be reused: ${unavailableBranchNames.join(", ")}. Return a different featureSlug.`
        : "";

    return [
      {
        role: "system" as const,
        content:
          "Generate concise metadata for a standalone implementation task. Return ONLY valid JSON with keys: title, description, featureSlug, taskKind. " +
          "title: 3-7 words, specific and action-oriented. description: one clear sentence under 180 characters. " +
          "featureSlug: lowercase kebab-case branch slug without any branch prefix. " +
          (selectedTaskKind
            ? `taskKind must be exactly ${selectedTaskKind}, as selected by the user. Do not change it. `
            : "taskKind must be exactly feature, bugfix, hotfix, or direct. ") +
          "The concrete branch name is rendered later from the selected project's Git Flow template." +
          unavailableBranchSummary,
      },
      {
        role: "user" as const,
        content: `Task title: ${taskTitle}\nImplementation request: ${firstUserContent}`,
      },
    ];
  };

  const updateConversationMetadataLocally = (
    conversationId: string,
    metadata: { title: string; description: string },
  ) => {
    set((state) => ({
      conversations: state.conversations.map((conversation) =>
        conversation.id === conversationId
          ? {
              ...conversation,
              title: metadata.title,
              description: metadata.description,
              updated_at: new Date().toISOString(),
            }
          : conversation,
      ),
    }));
  };

  const persistConversationMetadata = async (
    conversationId: string,
    metadata: { title: string; description: string },
  ) => {
    updateConversationMetadataLocally(conversationId, metadata);

    if (!tauriIpc.isTauriAvailable()) {
      return;
    }

    await tauriIpc.updateConversationDetails({
      id: conversationId,
      title: metadata.title,
      description: metadata.description,
    });
  };

  type ManualFeatureDraftRecovery = {
    taskId: string;
    conversationId: string;
    metadata: {
      title: string;
      description: string;
    };
  };

  const getManualFeatureDraftRecoveryMetadata = (
    conversationId: string,
  ): ManualFeatureDraftRecovery["metadata"] => {
    const conversation = get().conversations.find(
      (candidate) => candidate.id === conversationId,
    );

    return {
      title: conversation?.title?.trim() || "New feature",
      description: conversation?.description ?? "",
    };
  };

  const rollbackManualFeatureDraftAfterFailedLaunch = async (
    recovery: ManualFeatureDraftRecovery,
  ) => {
    try {
      await useTaskStore.getState().revertManualFeatureToDraft({
        taskId: recovery.taskId,
        conversationId: recovery.conversationId,
        title: recovery.metadata.title,
        description: recovery.metadata.description,
      });
      await persistConversationMetadata(
        recovery.conversationId,
        recovery.metadata,
      );
    } catch (error) {
      console.warn(
        "Failed to revert manual feature draft after assistant launch failure:",
        error,
      );
    }
  };

  const maybeFinalizeManualFeatureDraftForAssistantRequest = async (params: {
    conversationId: string;
    taskId: string;
    userContent: string;
    providerId: string;
    providerType: string;
    baseUrl: string;
    apiKey?: string;
    modelId: string;
    reasoningEffort?: ReasoningEffort | null;
    onStep?: (step: StandaloneTaskLaunchStep) => void;
  }): Promise<ManualFeatureDraftRecovery | null> => {
    const task = useTaskStore.getState().getTaskById(params.taskId);
    if (
      !task ||
      task.task_source !== "standalone" ||
      task.standalone_kind !== "manual_feature" ||
      task.draft !== true
    ) {
      return null;
    }

    const recovery: ManualFeatureDraftRecovery = {
      taskId: params.taskId,
      conversationId: params.conversationId,
      metadata: getManualFeatureDraftRecoveryMetadata(params.conversationId),
    };

    try {
      await finalizeManualFeatureDraftIfNeeded({
        conversationId: params.conversationId,
        taskId: params.taskId,
        firstUserContent: params.userContent,
        providerId: params.providerId,
        providerType: params.providerType,
        baseUrl: params.baseUrl,
        apiKey: params.apiKey,
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
        onStep: params.onStep,
      });
    } catch (error) {
      await rollbackManualFeatureDraftAfterFailedLaunch(recovery);
      throw error;
    }

    return recovery;
  };

  const shouldGenerateArchitectPlanTitleFromFirstMessage = (
    plan: ArchitectPlanRecord,
    conversationId: string,
  ): boolean =>
    plan.status !== "deleted" &&
    plan.conversationId === conversationId &&
    isCanonicalArchitectPlan(plan) &&
    isDefaultNewPlanFamilyLabel(plan.label) &&
    !hasPersistedArchitectStrategy(plan);

  const requestConversationMetadata = async (params: {
    firstUserContent: string;
    providerAdmission: import("../services/ipc/chatAdmission").ProviderAdmission;
    conversationId?: string;
    signal?: AbortSignal;
    providerId: string;
    providerType: string;
    baseUrl: string;
    apiKey?: string;
    modelId: string;
    reasoningEffort?: ReasoningEffort | null;
  }): Promise<{ title: string; description: string }> => {
    const output = await sendChatNonStreaming({
      providerAdmission: params.providerAdmission,
      conversationId: params.conversationId,
      signal: params.signal,
      providerId: params.providerId,
      providerType: params.providerType,
      baseUrl: params.baseUrl,
      apiKey: params.apiKey,
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      messages: prepareMetadataMessages(params.firstUserContent),
      onComplete: () => {},
      onError: () => {},
    });

    return extractMetadataFromModelOutput(output);
  };

  const requestConversationMetadataWithRetries = async (
    params: Parameters<typeof requestConversationMetadata>[0],
    attemptLimit: number,
  ): Promise<{ title: string; description: string }> => {
    let lastError: unknown = null;

    for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
      try {
        return await requestConversationMetadata(params);
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError ?? new Error("Failed to generate conversation metadata.");
  };

  const hydrateActiveArchitectPlanIfNeeded = async (params: {
    updatedPlan: ArchitectPlanRecord;
    targetBranch: string;
  }) => {
    const appState = useAppStore.getState();
    if (
      appState.activeArchitectPlanId !== params.updatedPlan.id ||
      resolveTargetBranch(appState.activePlanContext?.targetBranch) !==
        params.targetBranch
    ) {
      return;
    }

    appState.setPlanNodes(params.updatedPlan.nodes || []);
    appState.setPredictedBranches(params.updatedPlan.predictedBranches || []);
    appState.setActivePlanContext({
      id: params.updatedPlan.id,
      slug: params.updatedPlan.slug,
      title: params.updatedPlan.title,
      label: params.updatedPlan.label,
      description: params.updatedPlan.description,
      status: params.updatedPlan.status,
      targetBranch: params.updatedPlan.targetBranch,
      targetBranchesByProjectId: params.updatedPlan.targetBranchesByProjectId,
      executionModesByProjectId: params.updatedPlan.executionModesByProjectId,
      hasMixedTargetBranches:
        Boolean(params.updatedPlan.targetBranchesByProjectId) &&
        new Set(
          Object.values(params.updatedPlan.targetBranchesByProjectId || {}),
        ).size > 1,
    });

  };

  const syncConversationMetadataFromArchitectPlan = async (
    conversationId: string,
    plan: ArchitectPlanRecord,
    descriptionOverride?: string,
  ) => {
    await persistConversationMetadata(conversationId, {
      title: getArchitectPlanConversationTitle(plan),
      description: descriptionOverride ?? plan.description ?? "",
    });
  };

  const finalizeManualFeatureDraftIfNeeded = async (params: {
    conversationId: string;
    taskId: string;
    firstUserContent: string;
    providerId: string;
    providerType: string;
    baseUrl: string;
    apiKey?: string;
    modelId: string;
    reasoningEffort?: ReasoningEffort | null;
    onStep?: (step: StandaloneTaskLaunchStep) => void;
  }) => {
    const taskStore = useTaskStore.getState();
    const task = taskStore.getTaskById(params.taskId);
    if (
      !task ||
      task.task_source !== "standalone" ||
      task.standalone_kind !== "manual_feature" ||
      task.draft !== true
    ) {
      return;
    }

    params.onStep?.("creating_name");
    const metadataProviderContext =
      await resolveMetadataGenerationProviderContext({
        providerId: params.providerId,
        providerType: params.providerType,
        baseUrl: params.baseUrl,
        apiKey: params.apiKey,
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
      });
    const selectedTaskKind = task.task_kind ?? null;
    const keepSelectedTaskKind = (
      metadata: ReturnType<typeof buildManualFeatureFallbackMetadata>,
    ): ReturnType<typeof buildManualFeatureFallbackMetadata> =>
      selectedTaskKind ? { ...metadata, taskKind: selectedTaskKind } : metadata;

    const appState = useAppStore.getState();
    const executionTask = retargetImplementTaskForSelection(task, {
      standaloneProjects: appState.standaloneProjects,
      projectGroups: appState.projectGroups,
      selectedGroupId: appState.selectedGroupId,
      selectedProjectId: appState.selectedProjectId,
    });
    const projectIds = Array.from(
      new Set(
        [...(executionTask.project_ids || []), executionTask.project_id].filter(
          (projectId): projectId is string =>
            typeof projectId === "string" && projectId.trim().length > 0,
        ),
      ),
    );

    const renderManualFeatureBranchCandidates = (
      featureSlug: string,
      taskKind: StandaloneTaskKind,
    ): Array<{ projectId: string; branchName: string }> => {
      if (taskKind === "direct") {
        return [];
      }
      const projectIdsToCheck =
        projectIds.length > 0
          ? projectIds.filter((projectId) =>
              isProjectGitActionable(appState.getProjectById(projectId)),
            )
          : appState.selectedGroupId
            ? getScopedGitActionableProjectIds(
                {
                  standaloneProjects: appState.standaloneProjects,
                  projectGroups: appState.projectGroups,
                },
                appState.selectedGroupId,
                null,
              )
            : appState.selectedProjectId
              ? getScopedGitActionableProjectIds(
                  {
                    standaloneProjects: appState.standaloneProjects,
                    projectGroups: appState.projectGroups,
                  },
                  null,
                  appState.selectedProjectId,
                )
            : [];

      return projectIdsToCheck.map((projectId) => ({
        projectId,
        branchName: renderStandaloneTaskBranchName({
          taskKind,
          taskSlug: featureSlug,
          settings: appState.getProjectById(projectId)?.gitFlowSettings,
        }),
      }));
    };

    const findConflictingBranchCandidates = async (
      featureSlug: string,
      taskKind: StandaloneTaskKind,
    ): Promise<Array<{ projectId: string; branchName: string }>> => {
      if (!tauriIpc.isTauriAvailable()) {
        return [];
      }

      const branchCandidates = renderManualFeatureBranchCandidates(featureSlug, taskKind);

      const conflictResults = await Promise.all(
        branchCandidates.map(async (candidate) => {
          const repoPath = appState
            .getProjectById(candidate.projectId)
            ?.path?.trim();
          if (!repoPath) {
            return null;
          }

          const branches = await tauriIpc.gitBranchList(repoPath);
          const branchTaken = [...branches.local, ...branches.remote].some(
            (branch) =>
              branchNameMatchesCandidate(branch.name, candidate.branchName),
          );

          return branchTaken ? candidate : null;
        }),
      );

      return conflictResults.filter(
        (candidate): candidate is { projectId: string; branchName: string } =>
          Boolean(candidate),
      );
    };

    const requestManualFeatureMetadata = async (
      unavailableBranchNames: string[],
    ) => {
      const abortController = new AbortController();
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          abortController.abort();
          reject(new Error('Manual feature metadata generation timed out.'));
        }, MANUAL_FEATURE_METADATA_TIMEOUT_MS);
      });

      let output: string;
      try {
        output = await Promise.race([
          sendChatNonStreaming({
          providerAdmission: { kind: 'utility' },
            providerId: metadataProviderContext.providerId,
            providerType: metadataProviderContext.providerType,
            baseUrl: metadataProviderContext.baseUrl,
            apiKey: metadataProviderContext.apiKey,
            modelId: metadataProviderContext.modelId,
            reasoningEffort: metadataProviderContext.reasoningEffort,
            messages: prepareManualFeatureMetadataMessages(
              task.title,
              params.firstUserContent,
              unavailableBranchNames,
              selectedTaskKind,
            ),
            signal: abortController.signal,
            onComplete: () => {},
            onError: () => {},
          }),
          timeout,
        ]);
      } finally {
        if (timeoutId !== null) clearTimeout(timeoutId);
      }
      return keepSelectedTaskKind(extractManualFeatureMetadataFromModelOutput(output));
    };

    const resolveAvailableFallbackSlug = async (
      baseSlug: string,
    ): Promise<string> => {
      const normalizedBaseSlug = normalizeManualFeatureSlugInput(baseSlug);

      for (let suffix = 0; suffix < 50; suffix += 1) {
        const candidateSlug =
          suffix === 0
            ? normalizedBaseSlug
            : normalizeManualFeatureSlugInput(
                `${normalizedBaseSlug}-${suffix + 1}`,
              );
        const conflictingCandidates =
          await findConflictingBranchCandidates(candidateSlug, metadata.taskKind);
        if (conflictingCandidates.length === 0) {
          return candidateSlug;
        }
      }

      return `work-${Date.now().toString(36)}`;
    };

    let metadata = keepSelectedTaskKind(
      buildManualFeatureFallbackMetadata(params.firstUserContent, task.title),
    );
    let unavailableBranchNames: string[] = [];

    for (
      let attempt = 0;
      attempt < MANUAL_FEATURE_METADATA_ATTEMPT_LIMIT;
      attempt += 1
    ) {
      if (attempt === 0) {
        try {
          metadata = await requestManualFeatureMetadata(unavailableBranchNames);
        } catch {
          metadata = keepSelectedTaskKind(
            buildManualFeatureFallbackMetadata(params.firstUserContent, task.title),
          );
        }
      } else {
        try {
          metadata = await requestManualFeatureMetadata(unavailableBranchNames);
        } catch {
          metadata = {
            ...metadata,
            featureSlug: await resolveAvailableFallbackSlug(
              metadata.featureSlug,
            ),
          };
        }
      }

      const conflictingCandidates = await findConflictingBranchCandidates(
        metadata.featureSlug,
        metadata.taskKind,
      );
      if (conflictingCandidates.length === 0) {
        break;
      }

      unavailableBranchNames = Array.from(
        new Set([
          ...unavailableBranchNames,
          ...conflictingCandidates.map((candidate) => candidate.branchName),
        ]),
      );
      if (attempt === MANUAL_FEATURE_METADATA_ATTEMPT_LIMIT - 1) {
        metadata = {
          ...metadata,
          featureSlug: await resolveAvailableFallbackSlug(metadata.featureSlug),
        };
        break;
      }
    }

    updateConversationMetadataLocally(params.conversationId, metadata);

    params.onStep?.("creating_workspace");
    const [conversationMetadataResult, taskFinalizationResult] =
      await Promise.allSettled([
        tauriIpc.isTauriAvailable()
          ? tauriIpc.updateConversationDetails({
              id: params.conversationId,
              title: metadata.title,
              description: metadata.description,
            })
          : Promise.resolve(),
        taskStore.finalizeManualFeatureDraft({
          taskId: params.taskId,
          conversationId: params.conversationId,
          title: metadata.title,
          description: metadata.description,
          featureSlug: metadata.featureSlug,
          taskKind: metadata.taskKind,
        }),
      ]);
    if (taskFinalizationResult.status === "rejected") {
      throw taskFinalizationResult.reason;
    }
    if (conversationMetadataResult.status === "rejected") {
      throw conversationMetadataResult.reason;
    }
    await taskStore.startTask(params.taskId, {
      onWorkspacesPrepared: () => params.onStep?.("preparing_project"),
    });

    const refreshedTask = useTaskStore.getState().getTaskById(params.taskId);
    if (
      !refreshedTask ||
      refreshedTask.draft ||
      refreshedTask.status !== "InProgress"
    ) {
      const failureMessage =
        useTaskStore.getState().lastError ||
        "Failed to initialize the manual feature execution context.";
      throw new Error(failureMessage);
    }
  };

  const loadRecoverableArchitectPlan = async (params: {
    architectPlan: {
      planId: string;
      targetBranch: string;
    };
    conversationId: string;
  }): Promise<ArchitectPlanRecord | null> => {
    try {
      const plan = await getArchitectPlan(
        params.architectPlan.targetBranch,
        params.architectPlan.planId,
      );
      if (
        !plan ||
        !shouldGenerateArchitectPlanTitleFromFirstMessage(
          plan,
          params.conversationId,
        )
      ) {
        return null;
      }

      return plan;
    } catch (error) {
      console.warn(
        "Failed to load architect plan metadata from first message:",
        error,
      );
      return null;
    }
  };

  const bindPendingArchitectConversationIfNeeded = async (params: {
    architectPlan: {
      planId: string;
      targetBranch: string;
    };
    conversationId: string;
  }): Promise<boolean> => {
    const pendingConversationId = getPendingArchitectConversationId({
      targetBranch: params.architectPlan.targetBranch,
      planId: params.architectPlan.planId,
    });
    if (!pendingConversationId) {
      return true;
    }
    if (pendingConversationId !== params.conversationId) {
      return false;
    }

    try {
      await bindArchitectPlanConversation({
        branchName: params.architectPlan.targetBranch,
        planId: params.architectPlan.planId,
        conversationId: params.conversationId,
      });
      const draftConversationId = get().composerDraftConversationAliases[params.conversationId];
      if (draftConversationId) {
        // The plan now reopens this conversation, so its draft moves here.
        setComposerDraftConversationAlias(draftConversationId, params.conversationId, params.conversationId);
        get().migrateComposerDraftContext(
          `conversation:${draftConversationId}`,
          `conversation:${params.conversationId}`,
        );
      }
      clearPendingArchitectConversationForPlan({
        targetBranch: params.architectPlan.targetBranch,
        planId: params.architectPlan.planId,
      });
      return true;
    } catch (error) {
      logArchitectTranscriptEvent(
        "warn",
        "architect_conversation_binding_failed",
        {
          planId: params.architectPlan.planId,
          conversationId: params.conversationId,
          error: toServiceError(error).message,
        },
      );
      return false;
    }
  };

  const applyArchitectPlanInitialMetadata = async (params: {
    architectPlan: {
      planId: string;
      targetBranch: string;
    };
    conversationId: string;
    metadata: {
      title: string;
      description: string;
    };
  }): Promise<boolean> => {
    const recoverablePlan = await loadRecoverableArchitectPlan({
      architectPlan: params.architectPlan,
      conversationId: params.conversationId,
    });
    if (!recoverablePlan) {
      return false;
    }

    const nextDescription =
      recoverablePlan.description.trim() || params.metadata.description;
    const updatedPlan = await updateArchitectPlan({
      branchName: params.architectPlan.targetBranch,
      planId: recoverablePlan.id,
      label: params.metadata.title,
      description: nextDescription,
    });

    await syncConversationMetadataFromArchitectPlan(
      params.conversationId,
      updatedPlan,
      nextDescription,
    );
    await hydrateActiveArchitectPlanIfNeeded({
      updatedPlan,
      targetBranch: params.architectPlan.targetBranch,
    });

    set((state) => ({
      architectPlanNamingRecovery:
        state.architectPlanNamingRecovery?.planId === updatedPlan.id &&
        state.architectPlanNamingRecovery?.conversationId ===
          params.conversationId
          ? null
          : state.architectPlanNamingRecovery,
    }));

    return true;
  };

  // The plan keeps its default name; naming it stays an optional follow-up.
  const notifyArchitectPlanNamingRecovery = (planId: string) => {
    // A notice left from another plan must not act on the current recovery.
    const ownsRecovery = () => get().architectPlanNamingRecovery?.planId === planId;
    notify.actionRequired(
      i18n.t("architect.planNamingRecovery.title", "Plan name not generated"),
      {
        description: i18n.t("architect.planNamingRecovery.description", "The plan keeps its default name."),
        notificationKey: `architect-plan-naming:${planId}`,
        tone: "warning",
        actions: [
          {
            label: i18n.t("architect.planNamingRecovery.retryAi", "Retry AI"),
            onClick: async () => { if (ownsRecovery()) await get().retryArchitectPlanNamingRecovery(); },
          },
          {
            label: i18n.t("architect.planNamingRecovery.nameManually", "Name manually"),
            onClick: () => { if (ownsRecovery()) get().setArchitectPlanNamingRecoveryStage("manual"); },
          },
        ],
      },
    );
  };

  const maybeGenerateConversationMetadata = async (params: {
    conversationId: string;
    providerAdmission: import("../services/ipc/chatAdmission").ProviderAdmission;
    signal: AbortSignal;
    firstUserContent: string;
    providerId: string;
    providerType: string;
    baseUrl: string;
    apiKey?: string;
    modelId: string;
    reasoningEffort?: ReasoningEffort | null;
    architectPlan?: {
      planId: string;
      targetBranch: string;
    };
  }) => {
    const {
      conversationId,
      firstUserContent,
      providerId,
      providerType,
      baseUrl,
      apiKey,
      modelId,
      reasoningEffort,
      architectPlan,
    } = params;

    const initialConversation = get().conversations.find((conversation) => conversation.id === conversationId);
    const protectChatTitle = !architectPlan && initialConversation?.scope_mode === "Chat";
    const canApplyChatTitle = () => !protectChatTitle || (
      !manuallyRenamedConversationIds.has(conversationId) &&
      get().conversations.some((conversation) => conversation.id === conversationId && conversation.title === initialConversation?.title)
    );

    if (metadataGenerationInFlight.has(conversationId)) return;
    metadataGenerationInFlight.add(conversationId);

    try {
      if (protectChatTitle) {
        // Read the durable marker after earlier renames settle, including their
        // rollback on failure. A tentative rename must not cancel auto naming.
        const canGenerate = await enqueueConversationMetadataWrite(conversationId, async () => {
          if (!canApplyChatTitle() || deletedConversationIds.has(conversationId)) return false;
          if (!(await isDefaultChatTitle(initialConversation.title))) return false;
          if (tauriIpc.isTauriAvailable() && await tauriIpc.dbGetAppSetting(manualConversationTitleKey(conversationId))) return false;
          return canApplyChatTitle();
        });
        if (!canGenerate) return;
      }
      const metadataProviderContext =
        await resolveMetadataGenerationProviderContext({
          providerId,
          providerType,
          baseUrl,
          apiKey,
          modelId,
          reasoningEffort,
        });

      if (architectPlan) {
        const recoverablePlan = await loadRecoverableArchitectPlan({
          architectPlan,
          conversationId,
        });
        if (recoverablePlan) {
          try {
            const metadata = await requestConversationMetadataWithRetries(
              {
                firstUserContent,
                providerAdmission: { kind: 'utility' },
                ...metadataProviderContext,
              },
              ARCHITECT_PLAN_METADATA_ATTEMPT_LIMIT,
            );
            await applyArchitectPlanInitialMetadata({
              architectPlan,
              conversationId,
              metadata,
            });
          } catch (error) {
            console.warn(
              "Failed to generate architect plan metadata from first message:",
              error,
            );
            set({
              architectPlanNamingRecovery: {
                conversationId,
                planId: architectPlan.planId,
                targetBranch: architectPlan.targetBranch,
                firstUserContent,
                providerId,
                modelId,
                reasoningEffort,
                stage: "choice",
                isSubmitting: false,
                error: null,
              },
            });
            notifyArchitectPlanNamingRecovery(architectPlan.planId);
          }
          return;
        }

        return;
      }

      if (params.signal.aborted) throw new DOMException('Metadata cancelled before dispatch.', 'AbortError');
      const metadata = await requestConversationMetadata({
        firstUserContent, conversationId, providerAdmission: params.providerAdmission, signal: params.signal,
        ...metadataProviderContext,
      }).catch(error => {
        if (params.providerAdmission.kind === 'globalChat') throw error;
        return { title: getConversationFallbackTitle(firstUserContent), description: getConversationFallbackDescription(firstUserContent) };
      });

      if (protectChatTitle) {
        await enqueueConversationMetadataWrite(conversationId, async () => {
          if (!canApplyChatTitle() || deletedConversationIds.has(conversationId)) return;
          await persistConversationMetadata(conversationId, metadata);
        });
      } else {
        await persistConversationMetadata(conversationId, metadata);
      }
    } catch (error) {
      console.warn("Failed to update conversation metadata:", error);
    } finally {
      metadataGenerationInFlight.delete(conversationId);
    }
  };

  const persistProviderInputItemsForMessage = async (
    messageId: string,
    providerInputItems: unknown[] | undefined,
  ) => {
    if (!Array.isArray(providerInputItems) || providerInputItems.length === 0) {
      return;
    }

    const message = get().messages.find(
      (candidate) => candidate.id === messageId,
    );
    if (!message) {
      return;
    }

    try {
      await updateProviderInputItemsForMessage(chatPersistenceAdapters, {
        message,
        providerInputItems,
      });
      get().updateMessageFields(messageId, {
        provider_input_items: providerInputItems,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      throw buildSendError(
        `Failed to persist provider metadata for this message: ${normalized.message}`,
      );
    }
  };

  const captureSendSnapshot = (conversationId: string): ChatSendSnapshot => {
    // Capture UI selections synchronously before the use case can suspend.
    const app = useAppStore.getState();
    const provider = useProviderStore.getState();
    const chat = get();
    const mode = app.mode;
    return {
      mode,
      agentType: mode === "Implement" ? app.agentType : null,
      blueprintId: mode === "Architect" && !demoWorkflowJourney ? selectedBlueprintForConversation(conversationId)?.id : undefined,
      architectPlan: mode === "Architect" && demoWorkflowJourney && app.activeArchitectPlanId
        ? { planId: app.activeArchitectPlanId, targetBranch: resolveTargetBranch(app.activePlanContext?.targetBranch) }
        : undefined,
      conversationTaskId: chat.conversations.find((conversation) => conversation.id === conversationId)?.task_id ?? null,
      selectedTaskId: mode === "Implement" ? (app.selectedTaskId ?? "") : "",
      executionContext: resolveConversationExecutionContext(conversationId),
      composerContextRefs: persistableContextRefs(chat.composerContextRefs),
      composerRevision: composerContextRefsRevision,
      provider: {
        selectedProviderId: provider.selectedProviderId,
        selectedModelId: provider.selectedModelId,
        selectedReasoningEffort: provider.selectedReasoningEffort,
        isLoading: provider.isLoading,
        providerConfigs: provider.providerConfigs.map((config) => ({ ...config })),
      },
    };
  };

  const resolveSelectedConversationSources = (
    conversationId: string,
    content: string,
    refs: ChatMessage["context_refs"],
    preservePassages = false,
  ) => resolveConversationContextSources({
    targetConversationId: conversationId,
    request: content,
    refs,
    preservePassages,
    ports: {
      getConversation: tauriIpc.getConversation,
      getConversationSourceSnapshot: tauriIpc.getConversationSourceSnapshot,
      isSourceActive: (id) => isConversationRuntimeActive(
        getConversationRuntimeSnapshot(get().conversationRuntimeById, id),
      ),
    },
  });

  const revalidateQueuedExecutionContext = async (entry: QueuedSubmission) => {
    if (entry.intent.mode === "Architect" && !demoWorkflowJourney) {
      if (!entry.intent.blueprintId || selectedBlueprintForConversation(entry.input.conversationId)?.id !== entry.intent.blueprintId)
        throw new Error("The original blueprint is no longer selected.");
      return resolveProjectExecutionContext({ mode: "Architect", projects: [] });
    }
    const { revalidateQueuedExecutionContext: revalidate } = await import("./chat/chatQueuedSubmissionContext");
    return revalidate(entry, {
      app: () => useAppStore.getState(), tasks: () => useTaskStore.getState(),
      conversations: () => get().conversations, getPlan: getArchitectPlan,
    });
  };

  const drainQueuedSubmissions = async (conversationId: string): Promise<void> => {
    const epoch = queueRuntimeEpoch;
    try {
      const queue = queueRuntime ?? await getQueueRuntime();
      if (epoch === queueRuntimeEpoch) await queue.drain(conversationId);
    } catch (error) {
      // A background drain whose owner retired before its lazy import completed
      // has no work to dispatch. Other failures remain observable.
      if (epoch === queueRuntimeEpoch) throw error;
    }
  };

  const buildUserMessageForSend = async (params: {
    id?: string;
    conversationId: string;
    turnId: string;
    taskId: string;
    content: string;
    hiddenContext?: string;
    providerInputItems?: unknown[];
    contextRefs?: ChatMessage["context_refs"];
  }): Promise<ChatMessage> => {
    assertImplementConversationContext(params.conversationId);
    assertBlueprintAttachment(params.conversationId, params.contextRefs);
    try {
      return await createUserMessage(chatPersistenceAdapters, params);
    } catch (error) {
      const normalized = toServiceError(error);
      throw buildSendError(
        `Failed to save the message before sending: ${normalized.message}`,
      );
    }
  };

  const buildAssistantMessageForSend = async (params: {
    conversationId: string;
    turnId: string;
    taskId: string;
  }): Promise<ChatMessage> => {
    try {
      return await createAssistantPlaceholderMessage(
        chatPersistenceAdapters,
        params,
      );
    } catch (error) {
      const normalized = toServiceError(error);
      throw buildSendError(
        `Failed to create the assistant message before streaming: ${normalized.message}`,
      );
    }
  };

  const prepareAssistantStreamLaunch = async (params: PrepareAssistantStreamParams, beforePilotEffect?: () => Promise<void>) => {
    const capturedRuntime = turnRuntime.read(params.conversationId);
    assertImplementConversationContext(params.conversationId);
    const conflict = getConflictAssistantContext(params.conversationId);
    if (conflict) {
      await assertConflictAssistantSend(params.conversationId, params.resolvedTaskId);
      if (params.modeAtSend !== 'Implement') throw buildSendError('Conflict inspection requires Implement mode.');
      params = { ...params, internalAgentProfile: 'repo_auditor',
        executionContext: scopeConflictAssistantExecutionContext(params.executionContext ?? resolveConversationExecutionContext(params.conversationId), conflict),
        ...(params.turnCapabilities ? { turnCapabilities: {
          ...params.turnCapabilities, internalAgentProfile: 'repo_auditor',
          allowedToolIds: filterToolIdsForInternalAgentProfile(params.turnCapabilities.allowedToolIds, 'repo_auditor'),
          mcpTools: [], mcpServers: [], skillToolIds: [], runnableSkillToolIds: [],
        } } : {}),
      };
    }
    const isCurrent = () => (capturedRuntime.phase === "preparing" || capturedRuntime.phase === "overflow_recovery") &&
      turnRuntime.read(params.conversationId) === capturedRuntime &&
      !capturedRuntime.abortController?.signal.aborted && !deletedConversationIds.has(params.conversationId);
    const guardPreparationEffect = async <T>(effect: () => Promise<T>): Promise<T> => {
      if (!beforePilotEffect) return effect();
      await beforePilotEffect();
      if (!isCurrent()) throw new ChatTurnSupersededError();
      return effect();
    };
    const capturedPlan = params.turnCapabilities?.architectPlanContext ?? (params.architectPlanAtSend
      ? await getArchitectPlan(params.architectPlanAtSend.targetBranch, params.architectPlanAtSend.planId)
      : undefined);
    if (params.architectPlanAtSend && !capturedPlan) throw buildSendError(i18n.t(
      'chat.queuePlanUnavailable', 'The original plan is unavailable for this queued message.',
    ));
    const launch = await prepareChatRequest(params, {
      isCurrent,
      tasks: { find: (id) => useTaskStore.getState().getTaskById(id) },
      policy: {
        resolveInternalAgentProfile,
        filterForInternalAgentProfile: filterToolIdsForInternalAgentProfile,
      },
      tools: {
        canOfferPrivateCall: canOfferChatPrivateCall,
        previewGrantForTask,
        ensureLoaded: ensureToolsLoaded,
        loadStatus: () => {
          const tools = useToolsStore.getState();
          return {
            lastError: typeof tools.lastError === "string" ? tools.lastError : null,
            hasInternalTools: Object.keys(tools.internalTools).length > 0,
          };
        },
        mcpSnapshot: () => {
          const tools = useToolsStore.getState();
          return { servers: tools.mcpServers ?? [], enabledTools: () => tools.getEnabledMCPTools() };
        },
        allowedForMode: getAllowedToolIdsForCurrentMode,
        filterForImplementTask: filterToolIdsForImplementTask,
        filterForArchitectPlan: (ids, context) => demoWorkflowJourney ? filterToolIdsForArchitectPlan(ids, context, capturedPlan) : ids,
        resolveScopedMcp: (...args) => guardPreparationEffect(() => resolveScopedMcpRuntime(...args)),
        reportUnavailableMcpServers: (failures, description) => {
          devLogger.warn("Scoped MCP servers are unavailable", { failures });
          notify.warning(i18n.t(
            "notifications.mcpServersUnavailable",
            "Some MCP servers are unavailable",
          ), { description });
        },
        definitions: getToolDefinitionsForIds,
        guidedRetry: buildGuidedToolRetryPolicy,
      },
      configuration: {
        loadScoped: loadScopedTurnConfiguration,
        restrictTools: applyScopedToolRestrictions,
        loadRiskLevel: loadToolRiskLevelPreference,
        loadMaxTurns: () => loadPreference<ChatMaxTurnsPreference>(PREF_KEYS.CHAT_MAX_TURNS),
        webSearch: getStreamingWebSearchConfig,
      },
      skills: {
        createPermissionSnapshot: (conversationId, turnId) =>
          useSkillsStore.getState().createSkillPermissionSnapshot(conversationId, turnId),
        publishFeedback: (replyToMessageId, feedback) => set((state) => {
          const nextFeedback = { ...state.skillTurnFeedbackByMessageId };
          if (feedback) {
            nextFeedback[feedback.messageId] = feedback;
          } else {
            delete nextFeedback[replyToMessageId];
          }
          return { skillTurnFeedbackByMessageId: nextFeedback };
        }),
        toolIdsForRequest: getSkillToolIdsForRequest,
      },
      context: {
        executionContext: resolveConversationExecutionContext,
        prepareMessages: (...args) => guardPreparationEffect(() => prepareMessagesForRequest(...args, capturedPlan)),
        citations: (id) => useCitationsStore.getState().getConversationContextCitations(id),
        fileRefPath: getFileRefPath,
      },
      provider: {
        supportsNativeToolCalling: () => useProviderStore.getState().selectedSupportsNativeToolCalling(),
        ensureContextMetadata: (providerId, modelId, reason) =>
          guardPreparationEffect(() => useProviderStore.getState().ensureSelectedModelContextMetadata(providerId, modelId, reason)),
        modelContext: getSelectedModelContext,
        estimateSerializedPayloadTokens: estimateSerializedPayloadTokensForProvider,
      },
      compaction: {
        loadBudgetPolicy: loadContextBudgetPolicy,
        status: (id) => get().conversationCompactionStatusById[id],
        setStatus: setConversationCompactionStatus,
        compact: params => guardPreparationEffect(() => compactConversationMessages({ ...params, isCurrent, beforeEffect: beforePilotEffect })),
        recordEvent: (...args) => guardPreparationEffect(() => recordConversationCompactionEvent(...args)),
      },
      persistence: { providerInputItems: (...args) => guardPreparationEffect(() => persistProviderInputItemsForMessage(...args)) },
    });
    return { ...launch, architectPlanContext: capturedPlan };
  };

  const removeEmptyAssistantPlaceholderFromState = (
    state: ChatStore,
    messageId: string,
  ): Partial<ChatStore> => {
    const targetMessage =
      state.messages[state.messageIndexById[messageId] ?? -1] ??
      state.messages.find((message) => message.id === messageId);
    if (
      !targetMessage ||
      targetMessage.role !== "assistant" ||
      targetMessage.content.trim().length > 0 ||
      (targetMessage.tool_traces?.length ?? 0) > 0 ||
      (targetMessage.generation_attempts?.length ?? 0) > 0
    ) {
      return {};
    }

    const nextMessages = state.messages.filter(
      (message) => message.id !== messageId,
    );
    const messageIndexById = Object.fromEntries(
      nextMessages.map((message, index) => [message.id, index]),
    );
    const existingConversationMessages = getConversationMessagesFromState(
      state,
      targetMessage.conversation_id,
    );
    const conversationMessages = existingConversationMessages.filter(
      (message) => message.id !== messageId,
    );
    return {
      messages: nextMessages,
      messagesByConversationId: {
        ...state.messagesByConversationId,
        [targetMessage.conversation_id]: conversationMessages,
      },
      messageIndexById,
      conversations: state.conversations.map((conversation) =>
        conversation.id === targetMessage.conversation_id
          ? {
              ...conversation,
              message_count: conversationMessages.length,
              last_message:
                conversationMessages[conversationMessages.length - 1]
                  ?.content ?? "",
              updated_at: new Date().toISOString(),
            }
          : conversation,
      ),
    };
  };

  const applyAssistantLaunchError = (
    conversationId: string,
    sessionId: string,
    assistantMessageId: string | null,
    error: unknown,
    options?: { setSendState?: boolean },
  ) => {
    const normalized = toServiceError(error);
    const applied = turnRuntime.failLaunch(conversationId, sessionId, normalized.message);
    if (applied) {
      set(state => ({
        ...(assistantMessageId ? removeEmptyAssistantPlaceholderFromState(state, assistantMessageId) : {}),
        ...(options?.setSendState ? { sendState: "error" as const } : {}),
      }));
    }
    return { error: normalized, applied };
  };

  const replaceUserMessagePresentationLocally = (params: {
    messageId: string;
    turnId?: string | null;
    content: string;
    hiddenContext?: string;
    providerInputItems?: unknown[];
  }) => {
    const presentation = buildUserMessagePresentation(
      params.content,
      params.hiddenContext,
    );

    set((state) => {
      const targetIndex =
        typeof state.messageIndexById[params.messageId] === "number"
          ? state.messageIndexById[params.messageId]
          : state.messages.findIndex((message) => message.id === params.messageId);
      if (typeof targetIndex !== "number") {
        return state;
      }

      const currentMessage = state.messages[targetIndex];
      if (!currentMessage || currentMessage.role !== "user") {
        return state;
      }

      const updatedMessage: ChatMessage = {
        ...currentMessage,
        turn_id: params.turnId ?? currentMessage.turn_id ?? null,
        content: presentation.content,
        hidden_context: params.hiddenContext,
        provider_input_items: cloneProviderInputItems(
          params.providerInputItems,
        ),
        questionnaire_response_summary:
          presentation.questionnaire_response_summary,
      };
      const updatedMessages = [...state.messages];
      updatedMessages[targetIndex] = updatedMessage;
      const { messagesByConversationId, messageIndexById } =
        buildMessageState(updatedMessages);
      const updatedConversationMessages =
        messagesByConversationId[updatedMessage.conversation_id] ?? [];
      const conversationMeta = {
        message_count: updatedConversationMessages.length,
        last_message:
          updatedConversationMessages[updatedConversationMessages.length - 1]
            ?.content ?? "",
        updated_at: new Date().toISOString(),
      };

      return {
        messages: updatedMessages,
        messagesByConversationId,
        messageIndexById,
        conversations: state.conversations.map((conv) =>
          conv.id === updatedMessage.conversation_id
            ? { ...conv, ...conversationMeta }
            : conv,
        ),
      };
    });
  };

  const persistEditedUserMessage = async (params: {
    messageId: string;
    turnId?: string | null;
    content: string;
    hiddenContext?: string;
    contextRefs?: ChatMessage["context_refs"];
    providerInputItems?: unknown[];
    replaceStructuredFields?: boolean;
  }) => {
    const currentMessage = get().messages.find(
      (message) => message.id === params.messageId,
    );
    if (!currentMessage) {
      return;
    }

    const nextHiddenContext = params.replaceStructuredFields
      ? params.hiddenContext
      : currentMessage.hidden_context;
    const nextProviderInputItems = params.replaceStructuredFields
      ? cloneProviderInputItems(params.providerInputItems)
      : currentMessage.provider_input_items;

    try {
      await updateEditedUserMessage(chatPersistenceAdapters, {
        message: currentMessage,
        contextRefs: params.contextRefs,
        content: params.content,
        turnId: params.turnId,
        hiddenContext: nextHiddenContext,
        providerInputItems: nextProviderInputItems,
      });
      if (params.contextRefs) get().updateMessageFields(params.messageId, { context_refs: params.contextRefs });
      if (params.replaceStructuredFields) {
        replaceUserMessagePresentationLocally({
          messageId: params.messageId,
          turnId: params.turnId,
          content: params.content,
          hiddenContext: nextHiddenContext,
          providerInputItems: nextProviderInputItems,
        });
      } else {
        get().updateMessageContent(params.messageId, params.content);
        if (params.turnId) {
          get().updateMessageFields(params.messageId, {
            turn_id: params.turnId,
          });
        }
      }
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message, sendState: "error" });
      throw buildSendError(
        `Failed to save the edited message: ${normalized.message}`,
      );
    }
  };

  const trimConversationAfterMessage = async (params: {
    conversationId: string;
    messageId: string;
    clearQuestionnaireSession?: boolean;
    updatedMessage?: ChatMessage;
    assertUserWrite?: () => void;
    replayRecovery?: {
      sessionId: string;
      turnId: string;
      replayId: string;
      content: string;
      hiddenContext?: string;
      contextRefs?: ChatMessage["context_refs"];
      providerInputItems?: unknown[];
    };
  }) => {
    const existingCompactionState = await getConversationCompactionState(
      params.conversationId,
    );
    const stateBeforeReplay = get();
    const replayMessages = params.updatedMessage
      ? stateBeforeReplay.messages.map((message) =>
          message.id === params.updatedMessage!.id
            ? params.updatedMessage!
            : message,
        )
      : stateBeforeReplay.messages;

    const applyReplayTrimToState = (
      plan: ConversationReplayPlan<SessionCompactionEvent>,
    ) => {
      let persistedMessageImages: Record<string, MessageImageAttachment[]> | null = null;
      let persistedQuestionnaireDrafts: Record<
        string,
        ConversationQuestionnaireDraft
      > | null = null;
      set((current) => {
        const result = buildReplayTrimStatePatch({
          state: current,
          conversationId: params.conversationId,
          plan,
          updatedMessage: params.updatedMessage,
          clearQuestionnaireSession: params.clearQuestionnaireSession,
        });
        if (result.shouldPersistMessageImages) {
          persistedMessageImages = result.patch.messageImagesByMessageId;
        }
        if (result.shouldPersistQuestionnaireDrafts) {
          persistedQuestionnaireDrafts =
            result.patch.questionnaireDraftsByConversationId;
        }
        return result.patch;
      });
      if (persistedMessageImages) {
        persistMessageImageCache(persistedMessageImages);
      }
      if (persistedQuestionnaireDrafts) {
        saveQuestionnaireDraftsToStorage(persistedQuestionnaireDrafts);
      }
    };

    const plan = buildConversationReplayPlan({
      conversationId: params.conversationId,
      replayMessageId: params.messageId,
      conversationMessages: replayMessages,
      contextCompactionState: existingCompactionState,
      sessionCompactionEvents:
        stateBeforeReplay.sessionCompactionEventsByConversationId[
          params.conversationId
        ],
    });

    const queue = await getQueueRuntime();
    const invalidatedDirectionIds = await queue.invalidateDirectionTurns(params.conversationId,
      [...new Set(replayMessages.filter(message => message.conversation_id === params.conversationId &&
        (!plan.keptMessageIds.has(message.id) || message.id === params.messageId))
        .map(message => getMessageTurnId(message)).filter((id): id is string => Boolean(id)))]);
    try {
      await serializeAgentCodeCheckpointMutation(params.conversationId, async () => {
        const existing = await getLoadedAgentCodeCheckpoints(params.conversationId);
        const checkpointHistory = await loadAgentCodeCheckpointHistory(
          params.conversationId,
        );
        const pruned = pruneAgentCodeCheckpointsToMessageIds(
          existing,
          params.conversationId,
          plan.keptMessageIds,
        );
        const checkpointsChanged = pruned.length !== existing.length;
        const codeCheckpointsJson = checkpointsChanged
          ? serializeAgentCodeCheckpointHistory(
              pruned,
              checkpointHistory.oldestCompleteSequence,
            )
          : null;

        if (tauriIpc.isTauriAvailable()) {
          if (params.replayRecovery) {
            params.assertUserWrite?.();
            await tauriIpc.dbPrepareConversationReplay({
              conversationId: params.conversationId,
              messageId: params.messageId,
              sessionId: params.replayRecovery.sessionId,
              turnId: params.replayRecovery.turnId,
              replayId: params.replayRecovery.replayId,
              content: params.replayRecovery.content,
              hiddenContext: params.replayRecovery.hiddenContext ?? null,
              contextRefsJson: params.replayRecovery.contextRefs ? JSON.stringify(params.replayRecovery.contextRefs) : null,
              providerInputItemsJson: params.replayRecovery.providerInputItems
                ? JSON.stringify(params.replayRecovery.providerInputItems)
                : null,
              codeCheckpointsJson,
              deleteContextCompactionState: plan.shouldDeleteContextCompactionState,
            });
          } else {
            await tauriIpc.dbTrimConversationReplay({
              conversationId: params.conversationId,
              afterMessageId: params.messageId,
              codeCheckpointsJson,
              deleteContextCompactionState: plan.shouldDeleteContextCompactionState,
            });
          }
        } else {
          await deletePersistedMessagesAfter(
            chatPersistenceAdapters,
            params.conversationId,
            params.messageId,
          );
          if (checkpointsChanged) {
            await saveAgentCodeCheckpoints(params.conversationId, pruned);
          }
        }

        if (checkpointsChanged) {
          set((state) => ({
            agentCodeCheckpointsByConversationId: {
              ...state.agentCodeCheckpointsByConversationId,
              [params.conversationId]: pruned,
            },
          }));
        }
      });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message, sendState: "error" });
      throw buildSendError(
        `Failed to trim the conversation before retrying: ${normalized.message}`,
      );
    }

    applyReplayTrimToState(plan);
    useCitationsStore.getState().pruneConversationCitations(
      params.conversationId,
      Array.from(plan.keptMessageIds),
    );
    if (plan.shouldDeleteContextCompactionState) {
      conversationCompactionStateCache.delete(params.conversationId);
      setConversationCompactionStatus(params.conversationId, null);
    }
    try { await queue.finishDirectionDeletion(invalidatedDirectionIds); }
    catch (error) { console.warn('Direction cleanup remains pending after replay trim.', error); }
  };

  const restartAssistantFromEditedMessage = async (params: {
    providerAdmission: ProviderAdmission;
    architectPlanAtSend?: { planId: string; targetBranch: string };
    sessionId: string;
    turnId: string;
    messageId: string;
    conversationId: string;
    taskId: string;
    userContent: string;
    modeAtSend: AppMode;
    providerId: string;
    modelId: string;
    reasoningEffort?: ReasoningEffort | null;
    providerConfig: NonNullable<
      ReturnType<typeof useProviderStore.getState>["providerConfigs"][number]
    >;
    executionContext: ProjectExecutionContext;
    providerSupportsNativeToolCalling: boolean;
    abortController: AbortController;
    manualFeatureDraftRecovery?: ManualFeatureDraftRecovery | null;
    agentTypeAtSend: AgentType | null;
    replayRecovery?: {
      replayId: string;
      onLaunched: () => Promise<void>;
      onProgress: () => Promise<void>;
      onFailedBeforeProgress: () => Promise<void>;
    };
  }): Promise<boolean> => {
    continuationIntents.set(params.conversationId, { ...captureQueuedSubmission(params.turnId, {
      conversationId: params.conversationId, content: params.userContent, taskId: params.taskId,
      contextRefs: findChatMessageInState(get(), params.messageId)?.context_refs ?? [],
    }, {
      mode: params.modeAtSend, agentType: params.agentTypeAtSend, architectPlan: params.architectPlanAtSend,
      blueprintId: params.modeAtSend === "Architect" && !demoWorkflowJourney ? selectedBlueprintForConversation(params.conversationId)?.id : undefined,
      conversationTaskId: params.taskId, selectedTaskId: params.taskId, executionContext: params.executionContext,
      composerContextRefs: [], composerRevision: -1,
      provider: { selectedProviderId: params.providerId, selectedModelId: params.modelId,
        selectedReasoningEffort: params.reasoningEffort ?? null, isLoading: false, providerConfigs: [] },
    }), ownerSessionId: params.sessionId, ownerTurnId: params.turnId });
    let assistantMessageId: string | null = null;
    let preparedResources: AssistantStreamLaunch["resources"];
    let resourcesTransferred = false;
    const agentTypeAtSend = params.agentTypeAtSend;
    const cleanupCancelledAssistantPlaceholder = async (
      placeholderMessageId: string,
    ): Promise<void> => {
      set((state) =>
        removeEmptyAssistantPlaceholderFromState(state, placeholderMessageId),
      );
      if (
        turnRuntime.hasDirections(params.conversationId) ||
        turnRuntime.latestSession(
          params.conversationId,
        ) !== params.sessionId
      ) {
        return;
      }
      try {
        await deletePersistedMessagesAfter(
          chatPersistenceAdapters,
          params.conversationId,
          params.messageId,
        );
      } catch (error) {
        console.warn(
          "Failed to delete cancelled assistant placeholder after edit:",
          error,
        );
      }
    };
    const isCurrentPreparation = () => {
      const runtime = getConversationRuntimeSnapshot(
        get().conversationRuntimeById,
        params.conversationId,
      );
      return (
        !params.abortController.signal.aborted &&
        runtime.phase === "preparing" &&
        runtime.sessionId === params.sessionId &&
        runtime.turnId === params.turnId &&
        runtime.abortController === params.abortController
      );
    };

    try {
      const streamLaunch = await prepareAssistantStreamLaunch({
        providerAdmission: params.providerAdmission,
        conversationId: params.conversationId,
        replyToMessageId: params.messageId,
        userContent: params.userContent,
        resolvedTaskId: params.taskId ?? "",
        modeAtSend: params.modeAtSend,
        agentTypeAtSend,
        providerId: params.providerId,
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
        providerConfig: params.providerConfig,
        executionContext: params.executionContext,
        providerSupportsNativeToolCalling:
          params.providerSupportsNativeToolCalling,
      });
      preparedResources = streamLaunch.resources;
      if (!isCurrentPreparation()) {
        return false;
      }

      const assistantMessage = await buildAssistantMessageForSend({
        conversationId: params.conversationId,
        turnId: params.turnId,
        taskId: params.taskId,
      });
      if (!isCurrentPreparation()) {
        await cleanupCancelledAssistantPlaceholder(assistantMessage.id);
        return false;
      }
      rememberAssistantTurnContext(
        assistantMessage.id,
        params.conversationId,
        params.modeAtSend,
        agentTypeAtSend,
      );
      assistantMessageId = assistantMessage.id;
      get().addMessage(assistantMessage);
      updateConversationRuntimeIfSessionMatches(
        params.conversationId,
        params.sessionId,
        (runtime) =>
          runtime.phase === "preparing" &&
          runtime.turnId === params.turnId &&
          runtime.abortController === params.abortController
            ? {
                ...runtime,
                assistantMessageId: assistantMessage.id,
              }
            : runtime,
      );
      if (!isCurrentPreparation()) {
        return false;
      }

      if (params.replayRecovery) {
        await tauriIpc.dbMarkConversationReplayLaunched({
          conversationId: params.conversationId,
          replayId: params.replayRecovery.replayId,
        });
        await params.replayRecovery.onLaunched();
      }

      const started = startAssistantStream({
        resources: streamLaunch.resources,
        providerAdmission: params.providerAdmission,
        sessionId: params.sessionId,
        assistantMessage,
        conversationId: params.conversationId,
        replyToMessageId: params.messageId,
        userContent: params.userContent,
        modeAtSend: params.modeAtSend,
        architectPlanAtSend: params.architectPlanAtSend,
        agentTypeAtSend,
        resolvedTaskId: params.taskId ?? "",
        selectedProviderId: params.providerId,
        selectedModelId: params.modelId,
        selectedReasoningEffort: params.reasoningEffort,
        providerConfig: params.providerConfig,
        internalAgentProfile: streamLaunch.internalAgentProfile,
        messagesForRequest: streamLaunch.messagesForRequest,
        contextDiagnosticsBaselineSeed:
          streamLaunch.contextDiagnosticsBaselineSeed,
        executionContext: streamLaunch.executionContext,
        providerSupportsNativeToolCalling:
          params.providerSupportsNativeToolCalling,
        fileToolContext: streamLaunch.fileToolContext,
        allowedToolIds: streamLaunch.allowedToolIds,
        riskLevel: streamLaunch.riskLevel,
        scopedTurnConfiguration: streamLaunch.scopedTurnConfiguration,
        skillToolIds: streamLaunch.skillToolIds,
        runnableSkillToolIds: streamLaunch.runnableSkillToolIds,
        guidedToolRetry: streamLaunch.guidedToolRetry,
        showToolTraces: streamLaunch.showToolTraces,
        enableWebSearch: streamLaunch.enableWebSearch,
        enableWebFetch: streamLaunch.enableWebFetch,
        webSearchOptions: streamLaunch.webSearchOptions,
        mcpTools: streamLaunch.mcpTools,
        mcpServers: streamLaunch.mcpServers,
        maxTurns: streamLaunch.maxTurns,
        compactionDecision: streamLaunch.compactionDecision,
        abortController: params.abortController,
        replayRecovery: params.replayRecovery
          ? {
              replayId: params.replayRecovery.replayId,
              onProgress: params.replayRecovery.onProgress,
              onFailedBeforeProgress: params.replayRecovery.onFailedBeforeProgress,
            }
          : undefined,
      });
      resourcesTransferred = true;
      await started;
      return true;
    } catch (error) {
      if (error instanceof ChatTurnSupersededError && !isCurrentPreparation()) return false;
      if (params.manualFeatureDraftRecovery) {
        await rollbackManualFeatureDraftAfterFailedLaunch(
          params.manualFeatureDraftRecovery,
        );
      }
      applyAssistantLaunchError(
        params.conversationId,
        params.sessionId,
        assistantMessageId,
        error,
      );
      throw error;
    } finally {
      if (!resourcesTransferred) preparedResources?.release();
    }
  };

  const buildSkippedManualCompactionResult = (
    result: MaybeCompactConversationResult,
    reason: ManualCompactionSkipReason,
  ): ManualCompactionSkippedResult => ({
    outcome: "skipped",
    updatedAt: new Date().toISOString(),
    reason,
    footprintBefore: result.footprintBefore,
    userTurnCount: result.manualSkip?.userTurnCount ?? 0,
    retainedTurnCount: result.manualSkip?.retainedTurnCount ?? 2,
  });

  const buildCompletedManualCompactionResult = (
    result: MaybeCompactConversationResult,
  ): ManualCompactionCompletedResult => {
    const compactionState = result.compactionState;
    if (!compactionState) {
      return {
        outcome: "compacted",
        updatedAt: new Date().toISOString(),
        footprintBefore: result.footprintBefore,
        footprintAfter: result.footprintAfter,
        tokensSaved: Math.max(
          0,
          result.footprintBefore.totalEstimatedTokens -
            result.footprintAfter.totalEstimatedTokens,
        ),
        upToMessageId: "",
        summarySource: undefined,
      };
    }
    return {
      outcome: "compacted",
      updatedAt: compactionState.updatedAt,
      footprintBefore: result.footprintBefore,
      footprintAfter: result.footprintAfter,
      tokensSaved: Math.max(
        0,
        result.footprintBefore.totalEstimatedTokens -
          result.footprintAfter.totalEstimatedTokens,
      ),
      upToMessageId: compactionState.upToMessageId,
      summarySource: compactionState.summarySource,
    };
  };

  const compactConversationNow = async (
    conversationId: string,
  ): Promise<ManualCompactionResult> => {
    if (isAppShutdownGateActive()) {
      throw buildSendError(i18n.t("shutdown.closing", "Macro is closing. Try again after reopening it."));
    }
    if (!conversationId) {
      throw buildSendError("Select a conversation before compacting.");
    }
    if (conversationCompactionInProgress.has(conversationId)) {
      throw buildSendError(
        "Compaction is already in progress for this conversation.",
      );
    }
    conversationCompactionInProgress.add(conversationId);
    const previousCompactionStatus =
      get().conversationCompactionStatusById[conversationId] ?? null;
    const admissionCompactionStatus = buildCompactionActivityStatus({
      kind: "manual",
      previous: previousCompactionStatus,
    });
    setConversationCompactionStatus(conversationId, admissionCompactionStatus);

    let providerAdmission: ProviderAdmission | undefined;
    let compactionFailure: unknown;
    let requestResources: ChatRequestResources | undefined;
    let outcome: ManualCompactionResult | undefined;
    try {
      const compactionId = crypto.randomUUID();
      providerAdmission = await beginChatAdmission(conversationId, compactionId, compactionId, 'compaction');
      await getConversationCompactionState(conversationId);
      await ensureMessagesLoadedForConversation(conversationId);
      await ensureToolsLoaded();

      const providerState = useProviderStore.getState();
      const {
        selectedProviderId,
        selectedModelId,
        selectedReasoningEffort,
        providerConfigs,
      } = providerState;
      if (!selectedProviderId || !selectedModelId) {
        throw buildSendError("Select a provider and model before compacting.");
      }

      const providerConfig = providerConfigs.find(
        (provider) => provider.id === selectedProviderId,
      );
      if (!providerConfig) {
        throw buildSendError("Provider configuration not found.");
      }

      const resolvedApiKey =
        providerConfig.isLocal || providerHasAuthSession(providerConfig)
          ? providerConfig.apiKey
          : await providerState.resolveProviderApiKey(selectedProviderId);
      const providerConfigForUse = {
        ...providerConfig,
        apiKey: resolvedApiKey,
        apiKeyLoaded:
          providerConfig.apiKeyLoaded || resolvedApiKey !== undefined,
      };

      const conversation = get().conversations.find(
        (candidate) => candidate.id === conversationId,
      );
      const taskStatus = conversation?.task_id
        ? useTaskStore.getState().getTaskById(conversation.task_id)?.status ??
          null
        : null;
      const internalAgentProfile = resolveInternalAgentProfile({
        mode: useAppStore.getState().mode,
        taskStatus,
      });
      const allowedToolIds = await getAllowedToolIdsForCurrentMode(
        internalAgentProfile,
      );
      const preparedRequest = await prepareMessagesForRequest(
        conversationId,
        allowedToolIds,
        internalAgentProfile,
      );
      requestResources = preparedRequest.resources;
      const result = await compactConversationMessages({
        providerAdmission,
        conversationId,
        providerId: selectedProviderId,
        modelId: selectedModelId,
        reasoningEffort: selectedReasoningEffort,
        providerConfig: providerConfigForUse,
        allowedToolIds,
        systemMessage: preparedRequest.systemMessage,
        preparedMessages: preparedRequest.preparedMessages,
        orderedMessages: preparedRequest.orderedMessages,
        citations: preparedRequest.citations,
        mode: "manual",
        forceCompaction: true,
        forcePrune: true,
        displayAfterMessageId:
          preparedRequest.orderedMessages.at(-1)?.id ?? null,
      });

      if (result.manualSkip) {
        setConversationCompactionStatus(conversationId, previousCompactionStatus);
        outcome = buildSkippedManualCompactionResult(result, result.manualSkip.reason);
      } else if (!result.compactionState) {
        setConversationCompactionStatus(conversationId, previousCompactionStatus);
        outcome = buildSkippedManualCompactionResult(result, "not_enough_history");
      } else {
        outcome = buildCompletedManualCompactionResult(result);
      }
    } catch (error) {
      const normalized = toServiceError(error);
      compactionFailure = normalized;
      if (isProviderContextOverflowError(error)) {
        setConversationCompactionStatus(conversationId, {
          ...previousCompactionStatus,
          phase: "too_large",
          updatedAt: new Date().toISOString(),
          reason: "hard_stop_ratio",
          kind: "manual",
        });
      } else {
        setConversationCompactionStatus(conversationId, previousCompactionStatus);
      }
      set({ lastError: normalized.message });
    } finally {
      requestResources?.release();
      if (
        get().conversationCompactionStatusById[conversationId]
        === admissionCompactionStatus
      ) {
        setConversationCompactionStatus(conversationId, previousCompactionStatus);
      }
      if (providerAdmission?.kind === 'globalChat') {
        try {
          await tauriIpc.chatAdmissionFinishCompaction(providerAdmission.context, conversationId,
            getCompactionFinalizationInput(conversationId));
        } catch (error) {
          compactionFailure ??= toServiceError(error);
        }
      }
      conversationCompactionInProgress.delete(conversationId);
    }
    if (compactionFailure) throw compactionFailure;
    if (!outcome) throw buildSendError("Compaction did not produce a result.");
    return outcome;
  };

  const refreshConversationContextDiagnostics = async (
    conversationId: string,
    options?: {
      mode?: ConversationContextDiagnosticsRefreshMode;
      providerContext?: ConversationContextDiagnosticsProviderContext;
    },
  ): Promise<void> => {
    if (!conversationId) {
      return;
    }

    const mode = options?.mode ?? "full";
    if (mode === "live_stream") {
      const liveContext = resolveActiveLiveStreamDiagnosticsPayload(conversationId);
      if (!liveContext) {
        return;
      }
    }

    const requestId =
      (contextDiagnosticsRequestIds.get(conversationId) ?? 0) + 1;
    contextDiagnosticsRequestIds.set(conversationId, requestId);

    if (mode === "full") {
      markConversationContextDiagnosticsEstimating(conversationId);
    }

    const isStale = () =>
      contextDiagnosticsRequestIds.get(conversationId) !== requestId;

    let requestResources: ChatRequestResources | undefined;
    try {
      if (mode === "live_stream") {
        const liveDiagnostics =
          await buildLiveStreamContextDiagnostics(conversationId);
        if (!liveDiagnostics) return;

        if (
          isStale() ||
          !isLiveStreamEstimateCurrent(
            conversationId,
            liveDiagnostics.liveEstimate,
          )
        ) {
          return;
        }
        publishConversationContextDiagnostics(
          conversationId,
          liveDiagnostics.diagnostics,
        );
        return;
      }

      await ensureMessagesLoadedForConversation(conversationId);
      await ensureToolsLoaded();

      const providerContext = resolveContextDiagnosticsProviderContext(
        options?.providerContext,
      );

      const conversation = get().conversations.find(
        (candidate) => candidate.id === conversationId,
      );
      const taskStatus = conversation?.task_id
        ? useTaskStore.getState().getTaskById(conversation.task_id)?.status ??
          null
        : null;
      const internalAgentProfile = resolveInternalAgentProfile({
        mode: useAppStore.getState().mode,
        taskStatus,
      });
      const allowedToolIds = await getAllowedToolIdsForCurrentMode(
        internalAgentProfile,
      );
      const preparedRequest = await prepareMessagesForRequest(
        conversationId,
        allowedToolIds,
        internalAgentProfile,
      );
      requestResources = preparedRequest.resources;
      const toolDefinitions = getToolDefinitionsForIds(allowedToolIds);
      const currentCompactionState = await getConversationCompactionState(
        conversationId,
      );
      await useProviderStore
        .getState()
        .ensureSelectedModelContextMetadata(
          providerContext.providerId,
          providerContext.modelId,
          "pre_send",
        );
      const { footprintFields } = getSelectedModelContext(
        providerContext.providerId,
        providerContext.modelId,
        providerContext.providerType,
      );
      const budgetPolicy = await loadContextBudgetPolicy();

      const estimateSerializedPayloadTokens = (messages: StreamMessage[]) =>
        estimateSerializedPayloadTokensForProvider({
          messages,
          providerType: providerContext.providerType,
          providerId: providerContext.providerId,
          baseUrl: providerContext.baseUrl,
          modelId: providerContext.modelId,
        });
      const preparedMessagesForContext = normalizeMessagesForProviderContext(
        providerContext.providerType,
        preparedRequest.preparedMessages,
      );

      if (isStale()) {
        return;
      }

      const runtime = getConversationRuntimeSnapshot(
        get().conversationRuntimeById,
        conversationId,
      );
      const result = await buildCompactedMessagesForRequest({
        systemMessage: preparedRequest.systemMessage,
        preparedMessages: preparedMessagesForContext,
        orderedMessages: preparedRequest.orderedMessages,
        citations: preparedRequest.citations,
        toolDefinitions,
        ...footprintFields,
        providerType: providerContext.providerType,
        providerId: providerContext.providerId,
        baseUrl: providerContext.baseUrl,
        modelId: providerContext.modelId,
        currentCompactionState,
        estimateSerializedPayloadTokens,
        countProviderInputItems: shouldCountProviderInputItemsForContext(
          providerContext.providerType,
        ),
        mode: "blocking",
        budgetPolicy,
        generateSummary: async () =>
          currentCompactionState?.summaryText ?? null,
      });

      if (isStale()) {
        return;
      }

      const phase: ConversationContextDiagnostics["phase"] =
        isProviderRuntimeError(runtime)
          ? "provider_error"
          : result.footprintAfter.isHardStop
          ? "too_large"
            : isBlockableContextOverUsableBudget(result.footprintAfter)
              ? "needs_manual_compaction"
            : result.degraded
              ? "degraded"
              : result.compactionState
                ? "compacted"
                : "idle";

      const diagnostics = buildContextDiagnosticsFromFootprint({
        conversationId,
        providerId: providerContext.providerId,
        providerType: providerContext.providerType,
        modelId: providerContext.modelId,
        status: "ready",
        source: "full",
        phase,
        decision: result.decision,
        compactionPass: result.compactionState?.compactionPass,
        summaryFormatVersion: result.compactionState?.summaryFormatVersion,
        summarySource: result.compactionState?.summarySource,
        footprintBefore: result.footprintBefore,
        footprintAfter: result.footprintAfter,
        orderedMessages: preparedRequest.orderedMessages,
        preparedMessages: result.messages.slice(1),
        citations: preparedRequest.citations,
        repositoryInstructionSources:
          preparedRequest.repositoryInstructionContext.sources.map(
            toRepositoryInstructionDiagnosticSource,
          ),
        repositoryInstructionIssues:
          preparedRequest.repositoryInstructionContext.issues.map((issue) => ({ ...issue })),
        compactionState: result.compactionState,
      });

      publishConversationContextDiagnostics(conversationId, diagnostics);
    } catch (error) {
      if (isStale()) {
        return;
      }
      if (mode === "live_stream") {
        devLogger.info(
          `Live context diagnostics failed for conversation=${conversationId}: ${toServiceError(error).message}`,
        );
        return;
      }
      const normalized = toServiceError(error);
      const providerState = useProviderStore.getState();
      const providerConfig = providerState.providerConfigs.find(
        (provider) => provider.id === providerState.selectedProviderId,
      );
      const orderedMessages = getOrderedConversationMessages(conversationId);
      const diagnostics = buildContextDiagnosticsFromFootprint({
        conversationId,
        providerId: providerState.selectedProviderId ?? undefined,
        providerType: providerConfig?.providerType,
        modelId: providerState.selectedModelId ?? undefined,
        status: "error",
        source: "full",
        phase: "too_large",
        orderedMessages,
        preparedMessages: [],
        citations: [],
        error: normalized.message,
      });
      publishConversationContextDiagnostics(conversationId, diagnostics);
    } finally { requestResources?.release(); }
  };

  const runScheduledLiveContextDiagnosticsRefresh = (conversationId: string) => {
    const refreshState = getLiveContextDiagnosticsRefreshState(conversationId);
    if (refreshState.timeoutId !== null) {
      clearTimeout(refreshState.timeoutId);
      refreshState.timeoutId = null;
    }
    if (refreshState.inFlight) {
      refreshState.pending = true;
      return;
    }

    refreshState.inFlight = true;
    refreshState.pending = false;
    refreshState.lastStartedAt = Date.now();
    void refreshConversationContextDiagnostics(conversationId, { mode: "live_stream" })
      .finally(() => {
        refreshState.inFlight = false;
        if (refreshState.pending) {
          refreshState.pending = false;
          runScheduledLiveContextDiagnosticsRefresh(conversationId);
        }
      });
  };

  const scheduleLiveContextDiagnosticsRefresh = (
    conversationId: string,
    options?: { leading?: boolean },
  ) => {
    const refreshState = getLiveContextDiagnosticsRefreshState(conversationId);
    if (refreshState.inFlight) {
      refreshState.pending = true;
      return;
    }

    const now = Date.now();
    const elapsed = now - refreshState.lastStartedAt;
    if (options?.leading || elapsed >= LIVE_CONTEXT_DIAGNOSTICS_THROTTLE_MS) {
      runScheduledLiveContextDiagnosticsRefresh(conversationId);
      return;
    }

    if (refreshState.timeoutId !== null) {
      return;
    }
    refreshState.timeoutId = setTimeout(() => {
      runScheduledLiveContextDiagnosticsRefresh(conversationId);
    }, Math.max(0, LIVE_CONTEXT_DIAGNOSTICS_THROTTLE_MS - elapsed));
  };

  const recordLiveStreamContextEstimate = (params: {
    conversationId: string;
    sessionId: string;
    assistantMessageId: string;
    snapshot: LiveStreamContextSnapshot;
    baseline?: StreamContextDiagnosticsBaseline;
    leading?: boolean;
  }) => {
    let didRecord = false;
    set((state) => {
      const runtime = state.conversationRuntimeById[params.conversationId];
      if (
        runtime?.phase !== "streaming" ||
        runtime.sessionId !== params.sessionId ||
        runtime.assistantMessageId !== params.assistantMessageId
      ) {
        return state;
      }

      const previous =
        state.liveStreamContextEstimatesByConversationId[params.conversationId];
      if (
        previous &&
        previous.sessionId === params.sessionId &&
        previous.assistantMessageId === params.assistantMessageId &&
        params.snapshot.version < previous.version
      ) {
        return state;
      }
      const version = params.snapshot.version;
      // The runtime owns the isolated baseline. Reuse it only within this generation.
      const baseline = params.baseline
        ? { ...params.baseline, resources: params.baseline.resources?.retain() }
        : previous?.sessionId === params.sessionId &&
            previous.assistantMessageId === params.assistantMessageId
          ? previous.baseline
          : undefined;
      didRecord = true;
      return {
        liveStreamContextEstimatesByConversationId: {
          ...state.liveStreamContextEstimatesByConversationId,
          [params.conversationId]: {
            sessionId: params.sessionId,
            assistantMessageId: params.assistantMessageId,
            version,
            baseline,
            visibleContent: params.snapshot.visibleContent,
            visibleContentLength: params.snapshot.visibleContentLength,
            hiddenContext: params.snapshot.hiddenContext,
            providerInputItems: cloneProviderInputItems(
              params.snapshot.providerInputItems,
            ),
            providerTurnState: params.snapshot.providerTurnState,
            toolTraces: params.snapshot.toolTraces,
            updatedAt: new Date().toISOString(),
          },
        },
      };
    });
    if (!didRecord) {
      return;
    }
    scheduleLiveContextDiagnosticsRefresh(params.conversationId, {
      leading: params.leading,
    });
  };

  const createStreamCompaction = composeChatStreamCompaction({
    policy: {
      loadBudget: loadContextBudgetPolicy,
      summarize: (turn, input) => generateCompactionSummary(turn.providerConfig, turn.selectedProviderId,
        turn.selectedModelId, turn.selectedReasoningEffort, input, turn.conversationId, turn.providerAdmission),
      estimate: (turn, messages) => estimateSerializedPayloadTokensForProvider({
        messages, providerType: turn.providerConfig.providerType, providerId: turn.selectedProviderId,
        baseUrl: turn.providerConfig.baseUrl, modelId: turn.selectedModelId,
      }),
      footprint: turn => getSelectedModelContext(turn.selectedProviderId, turn.selectedModelId, turn.providerConfig.providerType).footprintFields,
      tools: turn => getToolDefinitionsForIds(turn.allowedToolIds, turn.mcpTools),
    },
    read: {
      status: id => get().conversationCompactionStatusById[id] ?? null,
      request: turn => prepareMessagesForRequest(turn.conversationId, turn.allowedToolIds,
        turn.internalAgentProfile, turn.modeAtSend, turn.agentTypeAtSend, undefined, undefined,
        turn.executionContext, turn.riskLevel, turn.architectPlanContext),
    },
    projection: {
      markConversationCompactionStarted, clearLatestRunningSessionCompactionEvent,
      setConversationCompactionStatus, completeLatestSessionCompactionEvent,
      info: message => devLogger.info(message),
    },
    persistence: { persistConversationCompactionState, recordConversationCompactionEvent },
  });

  const { start: launchAssistantStream } = createAssistantStreamRuntime({
    admission: {
      reserveResponse: reserveChatResponse,
      finishResponse: async (context, conversationId, message) => {
        await finishChatResponse(context, conversationId, message, () => removeUnsavedAssistantResponseFromStorage(message.id));
      },
      closePreparation: closeChatPreparation,
    },
    owner: turnRuntime,
    transport: options => streamChat({ ...options, architectProject: Boolean(
      options.mode === "Architect" && options.conversationId && selectedBlueprintForConversation(options.conversationId)?.project,
    ) }),
    isDeleted: (id) => deletedConversationIds.has(id),
    messages: {
      get: id => findChatMessageInState(get(), id) ?? undefined,
      ordered: getOrderedConversationMessages,
      append: (id, chunk) => get().appendToMessage(id, chunk),
      fields: (id, fields) => get().updateMessageFields(id, fields),
      content: (id, content) => get().updateMessageContent(id, content),
      completed: (id, content) => set(state => ({
        conversations: state.conversations.map(conversation => conversation.id === id ? {
          ...conversation, last_message: content.slice(0, 100) + (content.length > 100 ? "..." : ""),
          updated_at: new Date().toISOString(),
        } : conversation),
      })),
      removeEmpty: id => set(state => removeEmptyAssistantPlaceholderFromState(state, id)),
    },
    persistence: {
      adapters: chatPersistenceAdapters,
      complete: (...args) => persistAssistantStreamResult(...args),
      partial: message => persistAssistantPartialStreamResult(message),
      failed: markAssistantPersistenceFailure,
      sync: async (mode, conversationId, architectPlan) => {
        if (!demoWorkflowJourney && mode === "Architect") return;
        const turn = architectTurns.get(conversationId);
        if (turn) turn.syncInFlight = true;
        try {
          await syncMacroMetadataAfterStreamService({ mode, conversationId, architectPlan, trigger: "send" });
        } finally {
          if (architectTurns.get(conversationId) === turn) architectTurns.delete(conversationId);
        }
      },
    },
    tasks: {
      status: id => useTaskStore.getState().getTaskById(id)?.status,
      failed: id => useTaskStore.getState().markTaskFailed(id),
      awaitingResponse: id => useTaskStore.getState().markTaskAwaitingResponse(id),
    },
    provider: {
      reachable: (id, modelId) => useProviderStore.getState().markProviderReachable(id, { modelId }),
      recordOverflowLimit: (id, modelId, limit) => useProviderStore.getState().recordProviderModelContextOverflowLimit(id, modelId, limit),
      copilotTimeout: id => useProviderStore.getState().providerSettingsById?.[id]?.copilotSendTimeoutMs ?? null,
    },
    diagnostics: {
      record: recordLiveStreamContextEstimate,
      clear: clearLiveStreamContextEstimate,
      refresh: (id, providerContext) => refreshConversationContextDiagnostics(id, {
        mode: "full", providerContext: { ...providerContext, baseUrl: providerContext.baseUrl ?? "" },
      }),
    },
    prepare: prepareAssistantStreamLaunch,
    compaction: {
      status: id => get().conversationCompactionStatusById[id],
      setStatus: setConversationCompactionStatus,
      create: createStreamCompaction,
    },
    tools: { journal: chatToolInvocationJournal, execute: handleToolCall, preserve: preserveLargeToolResult, boundError: buildBoundedToolCallError },
    replay: { finalize: params => tauriIpc.dbFinalizeConversationReplay(params) },
  });

  const startAssistantStream = (params: AssistantStreamLaunch) => {
    const appState = useAppStore.getState();
    if (params.modeAtSend === "Architect" && params.architectPlanAtSend &&
        appState.mode === "Architect" && appState.activeArchitectPlanId === params.architectPlanAtSend.planId &&
        appState.activePlanContext?.targetBranch === params.architectPlanAtSend.targetBranch) {
      architectTurns.set(params.conversationId, {
        ...params.architectPlanAtSend,
        contextKey: buildChatContextKey(appState),
        sessionId: params.sessionId,
        turnId: getMessageTurnId(params.assistantMessage),
        assistantMessageId: params.assistantMessage.id,
        userMessageId: params.replyToMessageId,
        syncInFlight: false,
      });
    } else {
      architectTurns.delete(params.conversationId);
    }
    return launchAssistantStream(params);
  };

  const persistAssistantPartialStreamResult = async (
    assistantMessage: ChatMessage,
  ) => {
    await persistAssistantPartialResult(
      chatPersistenceAdapters,
      assistantMessage,
    );
  };

  const persistAssistantStreamResult = async (
    conversationId: string,
    assistantMessageId: string,
    result: StreamCompletionResult,
  ) => {
    const persistedAssistant = get()
      .getConversationMessages(conversationId)
      .find((message) => message.id === assistantMessageId);
    try {
      await persistAssistantCompletionResult(chatPersistenceAdapters, {
        assistantMessageId,
        persistedAssistant,
        result,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      throw buildSendError(
        `Failed to save assistant response: ${normalized.message}`,
      );
    }
  };

  const logArchitectTranscriptEvent = (
    level: "info" | "warn",
    event: string,
    payload: Record<string, unknown>,
  ) => {
    const entry = {
      event,
      at: new Date().toISOString(),
      ...payload,
    };

    if (level === "warn") {
      console.warn(JSON.stringify(entry));
      return;
    }

    devLogger.info(JSON.stringify(entry));
  };

  const selectConversationInState = (
    conversationId: string,
    mode: AppMode,
  ): boolean => {
    const state = get();
    if (
      !state.conversations.some(
        (candidate) => candidate.id === conversationId,
      )
    ) {
      return false;
    }

    if (
      state.selectedConversationId &&
      state.selectedConversationId !== conversationId
    ) {
      clearConversationSecurityState(state.selectedConversationId, true);
    }

    const changesConversation = state.selectedConversationId !== conversationId;
    // Context references belong to one composer. Clear the previous owner before
    // publishing a new selection; its saved draft/toolbox restores independently.
    // Pending Architect conversations have no persisted toolbox to clear for us.
    if (changesConversation) composerContextRefsRevision += 1;
    set((current) => ({
      ...(changesConversation ? { composerContextRefs: [] } : {}),
      selectedConversationId: conversationId,
      selectedConversationContextKey: current.activeContextKey,
      selectedConversationIdsByMode: {
        ...current.selectedConversationIdsByMode,
        [mode]: conversationId,
      },

    }));
    if (!tauriIpc.isTauriAvailable()) get().markAsRead(conversationId);
    return true;
  };

  const applyConversationSelection = (
    conversationId: string,
    mode: AppMode = useAppStore.getState().mode,
  ): boolean => {
    let appState = useAppStore.getState();
    const state = get();
    const conversation = state.conversations.find(
      (candidate) => candidate.id === conversationId,
    );
    if (!conversation) {
      return false;
    }

    if (
      mode === "Implement" &&
      getConversationScopeMode(conversation) === "Implement" &&
      conversation.task_id &&
      appState.selectedTaskId !== conversation.task_id
    ) {
      const resolvedTask = resolveImplementTaskForContext({
        selectedTaskId: conversation.task_id,
        tasks: useTaskStore.getState().tasks,
      });
      if (resolvedTask) {
        appState.setSelectedTask(resolvedTask.id);
        appState = useAppStore.getState();
      }
    }

    if (
      !isConversationAllowedForMode(
        conversation,
        mode,
        appState.selectedGroupId,
        appState.selectedProjectId,
        appState.selectedTaskId,
      )
    ) {
      return false;
    }

    return selectConversationInState(conversationId, mode);
  };

  const repairArchitectPlanConversationScope = async (params: {
    lifecycle?: LifecycleContext;
    conversationId: string;
    fallbackProjectId?: string | null;
    fallbackGroupId?: string | null;
  }): Promise<Conversation | null> => {
    const lifecycle = params.lifecycle;
    lifecycle?.assertActive();
    const appState = useAppStore.getState();
    const currentConversation =
      get().conversations.find(
        (conversation) => conversation.id === params.conversationId,
      ) ?? null;
    if (!currentConversation) {
      return null;
    }

    const repairedProjectId =
      params.fallbackProjectId !== undefined
        ? params.fallbackProjectId
        : currentConversation.project_id ?? appState.selectedProjectId ?? null;
    const repairedGroupId =
      params.fallbackGroupId !== undefined
        ? params.fallbackGroupId
        : appState.selectedGroupId ??
          getProjectGroupByProjectId(
            appState.projectGroups,
            repairedProjectId,
          )?.id ??
          currentConversation.group_id ??
          null;

    const repairedConversation: Conversation = {
      ...currentConversation,
      scope_mode: "Architect",
      task_id: null,
      group_id: repairedGroupId,
      project_id: repairedProjectId,
    };

    const needsRepair =
      currentConversation.scope_mode !== repairedConversation.scope_mode ||
      currentConversation.task_id !== repairedConversation.task_id ||
      currentConversation.group_id !== repairedConversation.group_id ||
      currentConversation.project_id !== repairedConversation.project_id;

    if (!needsRepair) {
      return currentConversation;
    }

    set((state) => ({
      conversations: state.conversations.map((conversation) =>
        conversation.id === params.conversationId
          ? repairedConversation
          : conversation,
      ),
    }));

    if (tauriIpc.isTauriAvailable()) {
      try {
        await tauriIpc.updateConversationScope({
          id: params.conversationId,
          scopeMode: "Architect",
          taskId: null,
          groupId: repairedGroupId,
          projectId: repairedProjectId,
        });
        lifecycle?.assertActive();
      } catch (error) {
      lifecycle?.assertActive();
        logArchitectTranscriptEvent(
          "warn",
          "architect_conversation_scope_repair_failed",
          {
            conversationId: params.conversationId,
            error: toServiceError(error).message,
          },
        );
      }
    }

    return repairedConversation;
  };

  const clearConversationSelection = (mode: AppMode) => {
    const previousSelectedConversationId = get().selectedConversationId;
    if (previousSelectedConversationId) {
      clearConversationSecurityState(previousSelectedConversationId, true);
    }
    set((current) => ({
      selectedConversationId: null,
      selectedConversationIdsByMode: {
        ...current.selectedConversationIdsByMode,
        [mode]: null,
      },
    }));
  };

  const beginArchitectPlanSwitchSelection = (params?: { requestId?: number }) => {
    set((current) => ({
      selectedConversationId:
        useAppStore.getState().mode === "Architect"
          ? null
          : current.selectedConversationId,
      selectedConversationIdsByMode: {
        ...current.selectedConversationIdsByMode,
        Architect: null,
      },
      restoreStatus: "resolving",
      pendingArchitectPlanSwitchRequestId:
        params?.requestId ?? current.pendingArchitectPlanSwitchRequestId,
      lastError: null,
    }));
  };

  const isLightweightBlankArchitectPlanPayload = (
    payload: ArchitectPlanActivationPayload,
  ): boolean =>
    !payload.conversationId &&
    !payload.sharedConversation &&
    (payload.resolutionMode === "blank_fast_path" ||
      getArchitectPlanLifecyclePhase({
        status: payload.plan.status,
        nodes: payload.plan.nodes,
        predictedBranches: payload.plan.predictedBranches,
        chatMessageCount: payload.chatMessages.length,
      }) === "blank");

  const createConversationRecord = async (params: {
    lifecycle?: LifecycleContext;
    title: string;
    taskId: string | null;
    projectId: string | null;
    groupId?: string | null;
    selectConversation?: boolean;
    modeOverride?: AppMode;
    pilotActionToken?: symbol;
  }): Promise<Conversation> => {
    const lifecycle = params.lifecycle;
    lifecycle?.assertActive();
    const {
      title,
      taskId,
      projectId,
      groupId,
      selectConversation = true,
    } = params;
    const appState = useAppStore.getState();
    const mode = params.modeOverride ?? appState.mode;
    const effectiveTaskId =
      mode === "Implement"
        ? (params.modeOverride ? taskId : appState.selectedTaskId ?? taskId)
        : taskId;
    if (effectiveTaskId) {
      assertPilotTaskActionAllowed(effectiveTaskId, params.pilotActionToken);
    }
    const linkedTask = effectiveTaskId
      ? useTaskStore.getState().getTaskById(effectiveTaskId)
      : undefined;
    if (mode === "Implement") assertLegacyTaskOwnership(linkedTask, effectiveTaskId ?? undefined);
    const resolvedTitle =
      mode === "Implement" && linkedTask?.title
        ? `Task - ${linkedTask.title}`
        : title.trim() || "New Conversation";
    const resolvedTaskId =
      mode === "Chat" ? null : mode === "Implement" ? effectiveTaskId : taskId;
    const resolvedProjectId =
      mode === "Chat"
        ? null
        : mode === "Implement"
          ? (projectId ??
            linkedTask?.project_id ??
            appState.selectedProjectId ??
            null)
          : projectId;
    const resolvedGroupId =
      mode === "Chat"
        ? null
        : mode === "Implement"
          ? (groupId ?? appState.selectedGroupId ?? null)
          : (groupId ?? null);
    const initialAISelection = getCurrentSelection();

    if (mode === "Implement" && resolvedTaskId) {
      const existingConversation = getLatestConversationForTask(resolvedTaskId);
      if (existingConversation) {
        const previousConversationId = get().selectedConversationId;
        if (
          selectConversation &&
          applyConversationSelection(existingConversation.id, mode)
        ) {
          persistSelectionForConversationSwitch(
            mode,
            previousConversationId,
            existingConversation.id,
          );
          await runAiSelectionRestore({
            lifecycle,
            mode,
            conversationId: existingConversation.id,
            activeContextKey: get().activeContextKey,
            shouldShowResolving: true,
          });
          lifecycle?.assertActive();
        }
        return existingConversation;
      }
    }

    let newConversation: Conversation;

    if (tauriIpc.isTauriAvailable()) {
      try {
        const dbConversation = await tauriIpc.createConversation({
          title: resolvedTitle,
          scopeMode: mode,
          taskId: resolvedTaskId,
          groupId: resolvedGroupId,
          projectId: resolvedProjectId,
          providerId: initialAISelection?.providerId ?? null,
          modelId: initialAISelection?.modelId ?? null,
          reasoningEffort: initialAISelection?.reasoningEffort ?? null,
        });
        lifecycle?.assertActive();
        newConversation = mapDbConversationToConversation(dbConversation);
      } catch (error) {
      lifecycle?.assertActive();
        const normalized = toServiceError(error);
        set({ lastError: normalized.message });
        throw new Error(
          `Impossible de créer la conversation de manière durable : ${normalized.message}`,
        );
      }
    } else {
      newConversation = {
        id: `conv-${createConversationSessionId()}`,
        title: resolvedTitle,
        description: "",
        scope_mode: mode,
        task_id: resolvedTaskId,
        group_id: resolvedGroupId,
        project_id: resolvedProjectId,
        provider_id: initialAISelection?.providerId ?? null,
        model_id: initialAISelection?.modelId ?? null,
        reasoning_effort: initialAISelection?.reasoningEffort ?? null,
        last_message: "",
        message_count: 0,
        updated_at: new Date().toISOString(),
        is_unread: true,
      };
    }

    set((state) => ({
      conversations: [newConversation, ...state.conversations],
      messagesByConversationId: {
        ...state.messagesByConversationId,
        [newConversation.id]: state.messagesByConversationId[newConversation.id] ?? [],
      },
      messageLoadStatusByConversationId: {
        ...state.messageLoadStatusByConversationId,
        [newConversation.id]: "ready",
      },
    }));

    const previousConversationId = get().selectedConversationId;
    if (
      selectConversation &&
      applyConversationSelection(newConversation.id, mode)
    ) {
      persistSelectionForConversationSwitch(
        mode,
        previousConversationId,
        newConversation.id,
      );
      persistSelectionForContext(mode, newConversation.id);
      await runAiSelectionRestore({
            lifecycle,
        mode,
        conversationId: newConversation.id,
        activeContextKey: get().activeContextKey,
        shouldShowResolving: true,
      });
      lifecycle?.assertActive();
    }

    return newConversation;
  };

  const createPendingArchitectConversationRecord = (params: {
    planId: string;
    targetBranch: string;
    title: string;
    fallbackProjectId: string | null;
    fallbackGroupId: string | null;
  }): Conversation => {
    const id = pendingArchitectConversationId(params.targetBranch, params.planId);
    const existing = get().conversations.find(
      (conversation) => conversation.id === id,
    );
    pendingArchitectConversationIdsByPlanKey.set(
      getArchitectPlanConversationCacheKey(params.targetBranch, params.planId),
      id,
    );
    pendingArchitectConversationDetailsById.set(id, params);
    if (existing) {
      return existing;
    }

    const now = new Date().toISOString();
    const initialAISelection = getCurrentSelection();
    const conversation: Conversation = {
      id,
      title: params.title,
      description: "",
      scope_mode: "Architect",
      task_id: null,
      group_id: params.fallbackGroupId,
      project_id: params.fallbackProjectId,
      provider_id: initialAISelection?.providerId ?? null,
      model_id: initialAISelection?.modelId ?? null,
      reasoning_effort: initialAISelection?.reasoningEffort ?? null,
      last_message: "",
      message_count: 0,
      updated_at: now,
      is_unread: false,
    };

    set((state) => ({
      conversations: [conversation, ...state.conversations],
      messagesByConversationId: {
        ...state.messagesByConversationId,
        [id]: [],
      },
      messageLoadStatusByConversationId: {
        ...state.messageLoadStatusByConversationId,
        [id]: "ready",
      },
    }));

    return conversation;
  };

  const replacePendingArchitectConversationId = (
    pendingConversationId: string,
    materializedConversationId: string,
  ) => {
    pendingArchitectConversationDetailsById.delete(pendingConversationId);
    set((state) => ({
      conversations: state.conversations.filter(
        (conversation) => conversation.id !== pendingConversationId,
      ),
      selectedConversationId:
        state.selectedConversationId === pendingConversationId
          ? materializedConversationId
          : state.selectedConversationId,
      selectedConversationIdsByMode: {
        ...state.selectedConversationIdsByMode,
        Architect:
          state.selectedConversationIdsByMode.Architect === pendingConversationId
            ? materializedConversationId
            : state.selectedConversationIdsByMode.Architect,
      },
      messagesByConversationId: Object.fromEntries(
        Object.entries(state.messagesByConversationId).filter(
          ([conversationId]) => conversationId !== pendingConversationId,
        ),
      ),
      messageLoadStatusByConversationId: Object.fromEntries(
        Object.entries(state.messageLoadStatusByConversationId).filter(
          ([conversationId]) => conversationId !== pendingConversationId,
        ),
      ),
    }));
  };

  const materializePendingArchitectConversationIfNeeded = async (
    conversationId: string,
  ): Promise<string> => {
    const pendingDetails =
      pendingArchitectConversationDetailsById.get(conversationId);
    if (!pendingDetails) {
      return conversationId;
    }

    const materialized = await createConversationRecord({
      title: pendingDetails.title,
      taskId: null,
      projectId: pendingDetails.fallbackProjectId,
      groupId: pendingDetails.fallbackGroupId,
      selectConversation: false,
    });
    pendingArchitectConversationIdsByPlanKey.set(
      getArchitectPlanConversationCacheKey(
        pendingDetails.targetBranch,
        pendingDetails.planId,
      ),
      materialized.id,
    );
    setComposerDraftConversationAlias(materialized.id, conversationId);
    replacePendingArchitectConversationId(conversationId, materialized.id);
    persistSelectionForContext("Architect", materialized.id);
    // Reference the created conversation at once: a send refused later, then a
    // reload, reopens it with its draft instead of creating another one.
    await bindPendingArchitectConversationIfNeeded({
      architectPlan: { planId: pendingDetails.planId, targetBranch: pendingDetails.targetBranch },
      conversationId: materialized.id,
    });

    return materialized.id;
  };

  const appendImportedMessagesToState = (
    conversationId: string,
    importedMessages: tauriIpc.DbMessage[] | TranscriptComparableMessage[],
  ): number => {
    if (importedMessages.length === 0) {
      return 0;
    }

    const state = get();
    const existingMessageIds = new Set(
      state.messages.map((message) => message.id),
    );
    const conversationById = new Map(
      state.conversations.map((conversation) => [
        conversation.id,
        conversation,
      ]),
    );
    const normalizedMessages = importedMessages
      .map((message) => {
        if ("conversation_id" in message) {
          return mapDbMessageToChatMessage(message, conversationById);
        }
        return {
          id: message.id,
          task_id: conversationById.get(conversationId)?.task_id ?? "",
          conversation_id: conversationId,
          role: message.role,
          content: message.content,
          timestamp: message.createdAt,
        } satisfies ChatMessage;
      })
      .filter((message) => !existingMessageIds.has(message.id));

    if (normalizedMessages.length === 0) {
      return 0;
    }

    const mergedMessages = [...state.messages, ...normalizedMessages];
    const latestImportedTimestamp =
      normalizedMessages[normalizedMessages.length - 1]?.timestamp ??
      new Date().toISOString();
    const conversationMeta = recalcConversation(
      conversationId,
      mergedMessages,
      latestImportedTimestamp,
    );

    set({
      ...buildMessageState(mergedMessages),
      messageLoadStatusByConversationId: {
        ...state.messageLoadStatusByConversationId,
        [conversationId]: "ready",
      },
      conversations: state.conversations.map((conversation) =>
        conversation.id === conversationId
          ? { ...conversation, ...conversationMeta }
          : conversation,
      ),
    });
    scheduleImplementAwaitingResponseReconciliation();

    return normalizedMessages.length;
  };

  const importTranscriptSuffix = async (
    conversationId: string,
    transcript: TranscriptComparableMessage[],
    lifecycle?: LifecycleContext,
  ): Promise<number> => {
    lifecycle?.assertActive();
    if (transcript.length === 0) {
      return 0;
    }

    if (tauriIpc.isTauriAvailable()) {
      try {
        const imported = await tauriIpc.importMessages(
          conversationId,
          transcript.map((message) => ({
            id: message.id,
            role: message.role,
            content: message.content,
            created_at: message.createdAt,
          })),
        );
        lifecycle?.assertActive();
        return appendImportedMessagesToState(conversationId, imported);
      } catch (error) {
      lifecycle?.assertActive();
        console.error("Failed to import architect transcript into DB:", error);
        throw error;
      }
    }

    return appendImportedMessagesToState(conversationId, transcript);
  };

  const syncArchitectMetadataFromDb = async (params: {
    branchName: string;
    planId: string;
    conversationId: string;
    reason: ArchitectTranscriptState["relation"];
  }) => {
    try {
      await syncArchitectPlanChatFromConversation({
        branchName: params.branchName,
        planId: params.planId,
        conversationId: params.conversationId,
      });
      logArchitectTranscriptEvent(
        "info",
        "architect_transcript_metadata_synced",
        params,
      );
    } catch (error) {
      logArchitectTranscriptEvent(
        "warn",
        "architect_transcript_metadata_sync_failed",
        {
          ...params,
          error: toServiceError(error).message,
        },
      );
      throw error;
    }
  };

  const upsertArchitectConversationSync = async (params: {
    conversationId: string;
    planId: string;
    targetBranch: string;
    transcriptRevision?: string | null;
    messageCount: number;
  }) => {
    if (!tauriIpc.isTauriAvailable()) {
      return;
    }
    try {
      await tauriIpc.dbUpsertArchitectPlanConversationSync({
        conversation_id: params.conversationId,
        plan_id: params.planId,
        target_branch: params.targetBranch,
        transcript_revision: params.transcriptRevision ?? null,
        message_count: params.messageCount,
      });
    } catch {
      // Sync stamps are an optimization; transcript reconciliation remains authoritative.
    }
  };

  const reconcileArchitectPlanConversation = async (params: {
    lifecycle?: LifecycleContext;
    plan: ArchitectPlanRecord;
    targetBranch: string;
    fallbackProjectId?: string;
    fallbackGroupId?: string;
    sharedConversation?: boolean;
    conversationIdHint?: string | null;
    chatMessagesHint?: ArchitectPlanActivationPayload["chatMessages"];
    chatMessagesLoaded?: boolean;
    chatTranscriptRevision?: string | null;
    chatMessageCount?: number;
    replicaScopeKey?: string | null;
    replicaProjectId?: string | null;
  }): Promise<{
    conversationId: string | null;
    restoredTranscript: boolean;
    createdConversation: boolean;
    deferredUntilTurnCompletion?: boolean;
  }> => {
    params.lifecycle?.assertActive();
    // Drain this durable reconciliation as a whole, including its journal and
    // compensation on domain failure. Frontend revocation is not a domain failure.
    const {
      plan,
      targetBranch,
      fallbackProjectId,
      fallbackGroupId,
      sharedConversation = false,
      conversationIdHint,
      chatMessagesHint,
      chatMessagesLoaded = chatMessagesHint !== undefined,
      chatTranscriptRevision = null,
      chatMessageCount,
      replicaScopeKey = null,
      replicaProjectId = null,
    } = params;
    const recoveryPlanContext = useAppStore.getState().activePlanContext;
    const recoveryContextKey = buildChatContextKey(useAppStore.getState());
    const recoveryGeneration = conversationResolutionGeneration;
    const ownsRecoveryContext = () => {
      const appState = useAppStore.getState();
      return recoveryGeneration === conversationResolutionGeneration &&
        appState.mode === "Architect" && appState.activeArchitectPlanId === plan.id &&
        appState.activePlanContext === recoveryPlanContext && appState.activePlanContext?.targetBranch === targetBranch &&
        buildChatContextKey(appState) === recoveryContextKey;
    };
    const hasExactReplicaIdentity = Boolean(replicaScopeKey || replicaProjectId);
    const resolvedConversationId = conversationIdHint ?? plan.conversationId ?? null;
    const existingConversation = resolvedConversationId
      ? (get().conversations.find(
          (conversation) => conversation.id === resolvedConversationId,
        ) ?? null)
      : null;
    let conversation =
      existingConversation && !sharedConversation ? existingConversation : null;
    let createdConversation = false;
    let createdConversationId: string | null = null;
    let createdConversationCleanupSaga: LinkedConversationDeletionSaga | null = null;
    let restoredTranscript = false;

    try {
    if (!conversation) {
      conversation = await createConversationRecord({
        title: getArchitectPlanConversationTitle(plan),
        taskId: null,
        projectId: fallbackProjectId ?? null,
        groupId: fallbackGroupId ?? null,
        selectConversation: false,
      });
      createdConversation = true;
      createdConversationId = conversation.id;
      const now = new Date().toISOString();
      createdConversationCleanupSaga = {
        ownerType: "plan",
        ownerId: plan.id,
        conversationId: conversation.id,
        phase: "plan_conversation_created",
        targetBranch,
        createdAt: now,
        updatedAt: now,
      };
      await startLinkedConversationDeletionSaga(createdConversationCleanupSaga);
    }

    const repairedConversation = await repairArchitectPlanConversationScope({
      conversationId: conversation.id,
      fallbackProjectId,
      fallbackGroupId,
    });
    if (repairedConversation) {
      conversation = repairedConversation;
    }

    const expectedTranscriptCount =
      typeof chatMessageCount === "number" && Number.isFinite(chatMessageCount)
        ? Math.max(0, Math.floor(chatMessageCount))
        : (chatMessagesHint?.length ?? 0);

    const transcriptResult =
      chatMessagesLoaded === false
        ? await getArchitectPlanChatTranscript(targetBranch, plan.id, {
            replicaScopeKey,
            replicaProjectId,
            expectedTranscriptRevision: chatTranscriptRevision,
            expectedMessageCount: expectedTranscriptCount,
          })
        : null;
    if (chatMessagesLoaded === false && !transcriptResult) {
      throw new Error(
        "Le transcript Architect correspondant à la tête du plan n’est plus disponible.",
      );
    }
    const transcript = transcriptResult?.messages ?? chatMessagesHint ?? [];
    const resolvedTranscriptRevision =
      transcriptResult?.transcriptRevision ?? chatTranscriptRevision ?? null;

    await ensureMessagesLoadedForConversation(conversation.id);
    const localMessages = getOrderedConversationMessages(conversation.id).map(
      toComparableChatMessage,
    );
    const transcriptMessages = transcript.map((message) => ({
      id: createdConversation ? crypto.randomUUID() : message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
    }));
    const transcriptState = compareArchitectTranscriptState(
      localMessages,
      transcriptMessages,
    );

    // The current turn has not persisted its final assistant transcript yet.
    // Defer only its own suffix or matching live snapshot, never an older local message.
    const ownTurn = architectTurns.get(conversation.id);
    const suffix = localMessages.slice(transcriptMessages.length);
    const onlyOwnSuffix = ownTurn && (
      suffix.length === 1 && suffix[0].id === ownTurn.assistantMessageId && suffix[0].role === "assistant" ||
      suffix.length === 2 && suffix[0].id === ownTurn.userMessageId && suffix[0].role === "user" &&
        suffix[1].id === ownTurn.assistantMessageId && suffix[1].role === "assistant"
    );
    const ownTranscriptPending = ownTurn && (
      transcriptState.relation === "metadata_prefix" && onlyOwnSuffix ||
      transcriptState.relation === "equal" && localMessages.at(-1)?.id === ownTurn.assistantMessageId
    );
    if (!createdConversation && !sharedConversation && hasExactReplicaIdentity &&
        ownTranscriptPending && ownTurn &&
        ownTurn.planId === plan.id && ownTurn.targetBranch === targetBranch &&
        ownTurn.contextKey === buildChatContextKey(useAppStore.getState()) &&
        get().selectedConversationId === conversation.id &&
        turnRuntime.latestSession(conversation.id) === ownTurn.sessionId &&
        (turnRuntime.matches({ ...ownTurn, conversationId: conversation.id }, "streaming") ||
          turnRuntime.matches({ ...ownTurn, conversationId: conversation.id }, "persisting") || ownTurn.syncInFlight) &&
        !turnRuntime.read(conversation.id).abortController?.signal.aborted) {
      if (ownsRecoveryContext()) architectConversationRecoveryContexts.delete(recoveryContextKey);
      return { conversationId: conversation.id, restoredTranscript: false,
        createdConversation: false, deferredUntilTurnCompletion: true };
    }

    if (transcriptState.relation === "db_prefix") {
      const importedCount = await importTranscriptSuffix(
        conversation.id,
        transcriptMessages.slice(localMessages.length),
      );
      const copiedMessages = getOrderedConversationMessages(conversation.id).map(toComparableChatMessage);
      if (compareTranscriptSequence(copiedMessages, transcriptMessages, getSemanticTranscriptFingerprint).relation !== "equal") {
        throw new Error("La copie du transcript Architect est incomplète. L’association au plan est annulée.");
      }
      restoredTranscript = importedCount > 0;
      if (importedCount > 0) {
        await upsertArchitectConversationSync({
          conversationId: conversation.id,
          planId: plan.id,
          targetBranch,
          transcriptRevision: resolvedTranscriptRevision,
          messageCount: transcriptMessages.length,
        });
        logArchitectTranscriptEvent(
          "info",
          "architect_transcript_restored_suffix",
          {
            planId: plan.id,
            conversationId: conversation.id,
            importedCount,
            dbCount: transcriptState.dbCount,
            metadataCount: transcriptState.metadataCount,
          },
        );
      }
    } else if (transcriptState.relation === "metadata_prefix") {
      if (!hasExactReplicaIdentity) {
        await syncArchitectMetadataFromDb({
          branchName: targetBranch,
          planId: plan.id,
          conversationId: conversation.id,
          reason: transcriptState.relation,
        });
        await upsertArchitectConversationSync({
          conversationId: conversation.id,
          planId: plan.id,
          targetBranch,
          transcriptRevision: null,
          messageCount: localMessages.length,
        });
      } else {
        logArchitectTranscriptEvent("warn", "architect_local_transcript_ahead", {
          planId: plan.id,
          conversationId: conversation.id,
          dbCount: transcriptState.dbCount,
          metadataCount: transcriptState.metadataCount,
        });
        throw new Error(
          "Le transcript local est plus récent que la réplique Architect active. La conversation reste désélectionnée et les métadonnées ne sont pas modifiées.",
        );
      }
    } else if (transcriptState.relation === "diverged") {
      logArchitectTranscriptEvent("warn", "architect_transcript_diverged", {
        planId: plan.id,
        conversationId: conversation.id,
        dbCount: transcriptState.dbCount,
        metadataCount: transcriptState.metadataCount,
      });
      if (hasExactReplicaIdentity) {
        throw new Error(
          "Le transcript local diverge de la réplique Architect active. La conversation reste désélectionnée pour éviter d’afficher un contenu incohérent.",
        );
      }
      await syncArchitectMetadataFromDb({
        branchName: targetBranch,
        planId: plan.id,
        conversationId: conversation.id,
        reason: transcriptState.relation,
      });
      await upsertArchitectConversationSync({
        conversationId: conversation.id,
        planId: plan.id,
        targetBranch,
        transcriptRevision: null,
        messageCount: localMessages.length,
      });
    } else {
      await upsertArchitectConversationSync({
        conversationId: conversation.id,
        planId: plan.id,
        targetBranch,
        transcriptRevision: resolvedTranscriptRevision,
        messageCount: transcriptMessages.length,
      });
    }

    if (conversation.id !== resolvedConversationId) {
      try {
        await updateArchitectPlan({
          branchName: targetBranch,
          planId: plan.id,
          conversationId: conversation.id,
        });
      } catch (error) {
        const normalized = toServiceError(error);
        throw new Error(
          `Impossible d’associer durablement la conversation au plan : ${normalized.message}`,
        );
      }
    }

    if (createdConversation) {
      try {
        if (!createdConversationCleanupSaga) {
          throw new Error('Génération de création de conversation introuvable.');
        }
        await removeLinkedConversationDeletionSaga(
          "plan",
          plan.id,
          targetBranch,
          getLinkedDeletionSagaGeneration(createdConversationCleanupSaga),
        );
      } catch (error) {
        // The persisted guard is safe to leave behind: bootstrap verifies the
        // plan binding before deciding whether it is a cleanup candidate.
        console.error("Plan conversation creation guard remains pending", error);
      }
    }

    } catch (error) {
      if (ownsRecoveryContext()) architectConversationRecoveryContexts.add(recoveryContextKey);
      if (!createdConversation || !createdConversationId) {
        throw error;
      }
      const conversationId = createdConversationId;
      deletedConversationIds.add(conversationId);
      const lastError = toServiceError(error).message;
      try {
        createdConversationCleanupSaga = {
          ...(createdConversationCleanupSaga ?? {
            ownerType: "plan",
            ownerId: plan.id,
            conversationId,
            targetBranch,
            createdAt: new Date().toISOString(),
          }),
          phase: "task_deleted",
          updatedAt: new Date().toISOString(),
          lastError,
        };
        await upsertLinkedConversationDeletionSaga(createdConversationCleanupSaga);
      } catch (sagaError) {
        console.error(
          "Plan conversation cleanup guard could not be updated",
          sagaError,
        );
      }
      try {
        await deletePersistedConversation(chatPersistenceAdapters, conversationId);
        await deleteConversationToolboxStateIfAvailable(conversationId);
        await applyLocalConversationRemoval([conversationId]);
        try {
          if (!createdConversationCleanupSaga) {
            throw new Error('Génération de création de conversation introuvable.');
          }
          await removeLinkedConversationDeletionSaga(
            "plan",
            plan.id,
            targetBranch,
            getLinkedDeletionSagaGeneration(createdConversationCleanupSaga),
          );
        } catch (sagaError) {
          console.error("Plan conversation cleanup guard remains pending", sagaError);
        }
      } catch (cleanupError) {
        const cleanupMessage = toServiceError(cleanupError).message;
        try {
          createdConversationCleanupSaga = {
            ...(createdConversationCleanupSaga ?? {
              ownerType: "plan",
              ownerId: plan.id,
              conversationId,
              targetBranch,
              createdAt: new Date().toISOString(),
            }),
            phase: "task_deleted",
            updatedAt: new Date().toISOString(),
            lastError: cleanupMessage,
          };
          await upsertLinkedConversationDeletionSaga(createdConversationCleanupSaga);
        } catch (sagaError) {
          throw new Error(
            `Impossible d’annuler la conversation créée pour le plan : ${cleanupMessage}; le journal de reprise a aussi échoué : ${toServiceError(sagaError).message}`,
          );
        }
        throw new Error(
          `Impossible d’annuler la conversation créée pour le plan ; le nettoyage sera repris automatiquement : ${cleanupMessage}`,
        );
      }
      throw error;
    }

    if (ownsRecoveryContext()) architectConversationRecoveryContexts.delete(recoveryContextKey);
    return {
      conversationId: conversation.id,
      restoredTranscript,
      createdConversation,
    };
  };

  const reconcileConversationAdmission = async (conversationId: string): Promise<{ runtime: string; handle: string }> => {
    const runtime = await ensureChatBrowser();
    const inspect = async (mayRemoveStaleDraft: boolean): Promise<{ runtime: string; handle: string }> => {
      // Capture before joining writers: a writer starting later invalidates the
      // native revision, even if its browser copy is not visible yet.
      const handle = await tauriIpc.chatAdmissionBeginReconciliation(runtime, conversationId);
      await turnRuntime.drain(conversationId);
      await queueRuntime?.joinWrites();
      await drainToolApprovalRecoveryWrites();
      await drainQuestionnaireDraftWrites();
      await drainComposerDraftWrites(conversationId);
      const messages = await loadConversationMessages(chatPersistenceAdapters, { conversationId, conversations: get().conversations });
      const drafts = readQuestionnaireDraftsFromStorage();
      const composerDrafts = readComposerDraftsFromStorage();
      const active = resolveActiveConversationQuestionnaire(conversationId, messages, drafts[conversationId]);
      if (mayRemoveStaleDraft && drafts[conversationId] && !active) {
        // A persisted human response can have won before its handoff ACK was
        // lost. Remove only the obsolete local draft; never send another turn.
        const next = { ...drafts };
        delete next[conversationId];
        await saveQuestionnaireDraftsToStorage(next);
        set(state => ({ questionnaireDraftsByConversationId: clearQuestionnaireDraftsForConversations(state.questionnaireDraftsByConversationId, [conversationId]) }));
        return inspect(false);
      }
      const approvals = await loadToolApprovalRecoveryMarkers();
      if (approvals.warning) throw new Error(approvals.warning);
      const observed: tauriIpc.ChatBrowserInspection = {
        queue: readQueuedSubmissions().filter(entry => entry.input.conversationId === conversationId).map(entry => entry.id),
        unsaved: readUnsavedAssistantResponsesFromStorage().filter(message => message.conversation_id === conversationId).map(message => message.id),
        approvals: approvals.markers[conversationId] ? [conversationId] : [],
        questions: active ? [active.assistantMessageId] : [],
        drafts: [
          ...(drafts[conversationId] ? [drafts[conversationId].assistantMessageId] : []),
          ...(composerDrafts[`conversation:${conversationId}`] ? ['composer-draft'] : []),
        ],
        steers: turnRuntime.pendingSteerIds(conversationId),
      };
      await tauriIpc.chatAdmissionCompleteReconciliation(runtime, handle, observed);
      return { runtime, handle };
    };
    return inspect(true);
  };

  const hydrateChatSnapshot = async (lifecycle?: LifecycleContext): Promise<void> => {
    lifecycle?.assertActive();
    resetNativeImageHydration();
    const approvalVersionsAtHydration = new Map(approvalMutationVersions);
    conversationCompactionStateCache.clear();
    agentCodeCheckpointLoadPromisesByConversationId.clear();
    messageLoadPromisesByConversationId.clear();
    let {
      conversations,
      messages,
      loadedConversationIds,
      bootstrapError,
    } = await loadChatBootstrapSnapshot(chatPersistenceAdapters);
    lifecycle?.assertActive();
    let replayRecoveryError: string | null = null;

    if (tauriIpc.isTauriAvailable()) {
      let restoredAnyReplay = false;
      for (const conversation of conversations) {
        lifecycle?.assertActive();
        // An admitted replay recovery retains its markers until the whole unit settles.
        const codeRecoveryKey = getAgentCodeReplayRecoveryKey(conversation.id);
        const codeRecoveryMarker = await tauriIpc.dbGetAppSetting(codeRecoveryKey);
        lifecycle?.assertActive();
        if (codeRecoveryMarker && getConversationScopeMode(conversation) === "Implement") {
          replayRecoveryBlockedConversationIds.add(conversation.id);
          replayRecoveryError =
            "An interrupted Implement replay was retained without changing its code or transcript.";
          continue;
        }

        let codeRecovery:
          | {
              phase: "pending" | "launched";
              rollbackPreview: AgentCodeReplayPreview;
            }
          | null = null;
        if (codeRecoveryMarker) {
          try {
            const recovery = JSON.parse(codeRecoveryMarker.value_json) as {
              version?: unknown;
              conversationId?: unknown;
              phase?: unknown;
              rollbackPreview?: unknown;
            };
            if (
              recovery.version !== 1 ||
              recovery.conversationId !== conversation.id ||
              (recovery.phase !== "pending" && recovery.phase !== "launched") ||
              !recovery.rollbackPreview ||
              typeof recovery.rollbackPreview !== "object"
            ) {
              throw new Error("The agent code replay recovery marker is invalid.");
            }
            codeRecovery = {
              phase: recovery.phase,
              rollbackPreview: recovery.rollbackPreview as AgentCodeReplayPreview,
            };
            if (codeRecovery.phase === "pending") {
              await recoverAgentCodeReplayPreview(codeRecovery.rollbackPreview);

              await tauriIpc.dbDeleteAppSetting(codeRecoveryKey);

              codeRecovery = null;
              replayRecoveryBlockedConversationIds.delete(conversation.id);
            }
          } catch (error) {

            replayRecoveryBlockedConversationIds.add(conversation.id);
            replayRecoveryError =
              "Replay recovery is pending for a conversation. Its code and transcript are preserved fail-closed; reload Macro to retry.";
            console.error(
              "Agent code replay recovery is pending for conversation",
              conversation.id,
              error,
            );
            continue;
          }
        }
        lifecycle?.assertActive();
        const marker = await tauriIpc.dbGetAppSetting(
          `conversationReplayRecovery:${conversation.id}`,
        );

        lifecycle?.assertActive();
        if (!marker) {
          if (codeRecovery?.phase === "launched") {
            try {
              await recoverAgentCodeReplayPreview(codeRecovery.rollbackPreview);

              await tauriIpc.dbDeleteAppSetting(codeRecoveryKey);

              replayRecoveryBlockedConversationIds.delete(conversation.id);
            } catch (error) {

              replayRecoveryBlockedConversationIds.add(conversation.id);
              replayRecoveryError =
                "Replay recovery is pending for a conversation. Its code is preserved fail-closed; reload Macro to retry.";
              console.error(
                "Agent code replay recovery is pending for conversation",
                conversation.id,
                error,
              );
            }
          }
          continue;
        }
        try {
          const recovery = JSON.parse(marker.value_json) as {
            replay_id?: unknown;
            session_id?: unknown;
            turn_id?: unknown;
            phase?: unknown;
          };
          const replayId = recovery.replay_id;
          const sessionId = recovery.session_id;
          const turnId = recovery.turn_id;
          if (
            typeof replayId !== "string" ||
            !replayId ||
            typeof sessionId !== "string" ||
            !sessionId ||
            typeof turnId !== "string" ||
            !turnId
          ) {
            throw new Error("The replay recovery marker is invalid.");
          }
          const restored = await tauriIpc.dbRestoreConversationReplay({
            conversationId: conversation.id,
            replayId,
            sessionId,
            turnId,
          });

          if (!restored) {
            // A launched replay that has already persisted output (or lost the
            // race to a later turn) must win over the old snapshot. Finalizing
            // only removes that exact launched marker; otherwise it remains
            // fail-closed and is retried at the next bootstrap.
            if (recovery.phase === "launched") {
              if (codeRecovery?.phase === "launched") {
                await tauriIpc.dbDeleteAppSetting(codeRecoveryKey);

                codeRecovery = null;
              }
              await tauriIpc.dbFinalizeConversationReplay({
                conversationId: conversation.id,
                replayId,
              });

              const remaining = await tauriIpc.dbGetAppSetting(
                `conversationReplayRecovery:${conversation.id}`,
              );

              if (!remaining) {
                replayRecoveryBlockedConversationIds.delete(conversation.id);
                continue;
              }
            }
            throw new Error("The replay recovery marker could not be applied safely.");
          }
          if (codeRecovery?.phase === "launched") {
            await recoverAgentCodeReplayPreview(codeRecovery.rollbackPreview);

            await tauriIpc.dbDeleteAppSetting(codeRecoveryKey);

            codeRecovery = null;
          }
          replayRecoveryBlockedConversationIds.delete(conversation.id);
          restoredAnyReplay = true;
        } catch (error) {

          replayRecoveryBlockedConversationIds.add(conversation.id);
          replayRecoveryError =
            "Replay recovery is pending for a conversation. Its transcript is preserved and editing is locked; reload Macro to retry.";
          console.error("Replay recovery is pending for conversation", conversation.id, error);
        }
      }
      lifecycle?.assertActive();
      if (restoredAnyReplay) {
        ({ conversations, messages, loadedConversationIds, bootstrapError } =
          await loadChatBootstrapSnapshot(chatPersistenceAdapters));
        lifecycle?.assertActive();
      }
    }

    if (bootstrapError) {
      console.warn(
        "Falling back to conversation-only chat hydration path:",
        bootstrapError,
      );
    }

    let pendingLinkedTaskDeletions;
    try {
      pendingLinkedTaskDeletions = await loadLinkedConversationDeletionSagas();
      lifecycle?.assertActive();
    } catch (error) {
      lifecycle?.assertActive();
      if (error instanceof LinkedConversationDeletionSagaCorruptionError) {
        error.recoverableConversationIds.forEach((conversationId) => {
          deletedConversationIds.add(conversationId);
        });
      }
      throw error;
    }
    const completedPendingConversationDeletionIds = new Set<string>();
    for (const saga of pendingLinkedTaskDeletions) {
      if (!demoWorkflowJourney && saga.ownerType === "plan") continue;
      lifecycle?.assertActive();
      // Deletion plus toolbox cleanup and journal removal are one durable unit.
      if (
        saga.ownerType === "plan" &&
        saga.phase === "plan_conversation_created"
      ) {
        if (!saga.targetBranch) {
          console.error(
            "Plan conversation creation guard has no target branch and remains fail-closed",
            saga.conversationId,
          );
          continue;
        }
        try {
          const plan = await getArchitectPlan(saga.targetBranch, saga.ownerId);
          if (lifecycle?.isActive() === false) break;

          if (plan?.conversationId === saga.conversationId) {
            await removeLinkedConversationDeletionSaga(
              saga.ownerType,
              saga.ownerId,
              saga.targetBranch,
              getLinkedDeletionSagaGeneration(saga),
            );

            continue;
          }
          await deletePersistedConversation(chatPersistenceAdapters, saga.conversationId);

          await deleteConversationToolboxStateIfAvailable(saga.conversationId);

          await removeLinkedConversationDeletionSaga(
            saga.ownerType,
            saga.ownerId,
            saga.targetBranch,
            getLinkedDeletionSagaGeneration(saga),
          );

          completedPendingConversationDeletionIds.add(saga.conversationId);
        } catch (error) {

          console.error(
            "Plan conversation creation cleanup remains pending",
            saga.conversationId,
            error,
          );
        }
        continue;
      }
      if (saga.ownerType === "plan" && saga.phase === "plan_deleting") {
        if (!saga.targetBranch) {
          console.error(
            "Plan deletion guard has no target branch and remains fail-closed",
            saga.conversationId,
          );
          continue;
        }
        try {
          const plan = await getArchitectPlan(saga.targetBranch, saga.ownerId);
          if (lifecycle?.isActive() === false) break;

          if (plan && plan.status !== "deleted") {
            continue;
          }
          await deletePersistedConversation(chatPersistenceAdapters, saga.conversationId);

          await deleteConversationToolboxStateIfAvailable(saga.conversationId);

          await removeLinkedConversationDeletionSaga(
            saga.ownerType,
            saga.ownerId,
            saga.targetBranch,
            getLinkedDeletionSagaGeneration(saga),
          );

          completedPendingConversationDeletionIds.add(saga.conversationId);
        } catch (error) {

          console.error("Plan conversation deletion remains pending", saga.conversationId, error);
        }
        continue;
      }
      if (
        (saga.ownerType !== "plan" && saga.ownerType !== "conversation") ||
        saga.phase !== "task_deleted"
      ) {
        continue;
      }
      try {
        await deletePersistedConversation(chatPersistenceAdapters, saga.conversationId);

        await deleteConversationToolboxStateIfAvailable(saga.conversationId);

        await removeLinkedConversationDeletionSaga(
          saga.ownerType,
          saga.ownerId,
          saga.targetBranch,
          getLinkedDeletionSagaGeneration(saga),
        );

        completedPendingConversationDeletionIds.add(saga.conversationId);
      } catch (error) {

        console.error("Plan conversation deletion remains pending", saga.conversationId, error);
      }
    }
    lifecycle?.assertActive();
    pendingLinkedTaskDeletions = await loadLinkedConversationDeletionSagas();
    lifecycle?.assertActive();
    const pendingConversationIds = new Set(
      pendingLinkedTaskDeletions
        .filter((saga) =>
          (demoWorkflowJourney || saga.ownerType !== "plan") &&
          saga.phase !== "prepared" &&
          saga.phase !== "draft_reverting" &&
          saga.phase !== "draft_reverted"
        )
        .map((saga) => saga.conversationId),
    );
    completedPendingConversationDeletionIds.forEach((conversationId) => {
      pendingConversationIds.add(conversationId);
    });
    pendingConversationIds.forEach((conversationId) => {
      deletedConversationIds.add(conversationId);
    });
    const visibleConversations = conversations.filter(
      (conversation) =>
        !pendingConversationIds.has(conversation.id) &&
        !replayRecoveryBlockedConversationIds.has(conversation.id),
    );
    const visibleConversationIds = new Set(
      visibleConversations.map((conversation) => conversation.id),
    );
    const persistedVisibleMessages = messages.filter(
      (message) =>
        !pendingConversationIds.has(message.conversation_id) &&
        !replayRecoveryBlockedConversationIds.has(message.conversation_id),
    );
    const recoveredAssistantResponses =
      loadUnsavedAssistantResponsesFromStorage().filter((message) =>
        visibleConversationIds.has(message.conversation_id),
      );
    const recoveredMerge = await reconcileResponseCopies(persistedVisibleMessages, recoveredAssistantResponses);
    const visibleMessages = recoveredMerge.messages;
    if (tauriIpc.isTauriAvailable()) {
      const sharedMetadata = await tauriIpc.conversationMetadata();
      lifecycle?.assertActive();
      conversations = conversations.map(c => ({ ...c, is_unread: sharedMetadata.some(m => m.conversation_id === c.id && m.response_revision > m.read_revision) }));
    }
    const sharedConversationById = new Map(conversations.map(c => [c.id,c]));
    const hydratedVisibleConversations = visibleConversations.map(
      (conversation) => {
        const conversationMessages = visibleMessages.filter(
          (message) => message.conversation_id === conversation.id,
        );
        const latestMessage = conversationMessages.at(-1);
        conversation = sharedConversationById.get(conversation.id) ?? conversation;
        if (!latestMessage?.persistence_state) return conversation;
        return {
          ...conversation,
          message_count: Math.max(
            conversation.message_count,
            conversationMessages.length,
          ),
          last_message: latestMessage.content,
          updated_at: latestMessage.timestamp,
        };
      },
    );

    pruneConversationSelections(hydratedVisibleConversations);

    const loadedImages = loadMessageImagesFromStorage();
    await useConversationArchiveStore.getState().hydrateArchivedConversationIds(lifecycle);
    const archivedConversationPreference = Array.from(useConversationArchiveStore.getState().archivedConversationIds);
    lifecycle?.assertActive();
    const archivedConversationIds = Array.isArray(archivedConversationPreference)
      ? new Set(
          archivedConversationPreference.filter(
            (value): value is string => typeof value === "string" && Boolean(value.trim()),
          ),
        )
      : EMPTY_STRING_SET;
    await drainComposerDraftWrites().catch(() => undefined);
    const composerDraftsByContextKey = restorePersistedComposerDrafts(
      hydratedVisibleConversations,
      archivedConversationIds,
    );

    const restoredApprovals: Record<string, PendingToolApproval> = {};
    let markers: Record<string, string> = {};
    let toolApprovalRecoveryError: string | null = null;
    try {
      const recovery = await loadToolApprovalRecoveryMarkers();
      lifecycle?.assertActive();
      markers = recovery.markers;
      toolApprovalRecoveryError = recovery.warning;
    } catch (error) {
      lifecycle?.assertActive();
      // Preserve unknown/corrupt recovery data, while keeping chat accessible.
      toolApprovalRecoveryError = toServiceError(error).message;
    }
    for (const [conversationId, marker] of Object.entries(markers)) {
      try {
        const conversation = visibleConversations.find((candidate) => candidate.id === conversationId);
        const task = conversation?.task_id ? useTaskStore.getState().getTaskById(conversation.task_id) : null;
        const eligible = conversation && !archivedConversationIds.has(conversationId) && task?.status !== "Completed";
        const transcript = eligible ? await loadConversationMessages(chatPersistenceAdapters, { conversationId, conversations }) : [];
        lifecycle?.assertActive();
        if ((approvalMutationVersions.get(conversationId) ?? 0) !== (approvalVersionsAtHydration.get(conversationId) ?? 0)) continue;
        const restored = eligible ? restoreToolApprovalRecovery(marker, conversationId, transcript) : null;
        if (restored) {
          restoredApprovals[conversationId] = restored;
          const existingIds = new Set(visibleMessages.map((message) => message.id));
          visibleMessages.push(...transcript.filter((message) => !existingIds.has(message.id)));
          loadedConversationIds.add(conversationId);
        } else { await persistToolApprovalRecovery(conversationId, null); lifecycle?.assertActive(); }
      } catch (error) {
        lifecycle?.assertActive();
        toolApprovalRecoveryError = toServiceError(error).message;
      }
    }
    for (const [conversationId, version] of approvalMutationVersions) {
      if (version !== (approvalVersionsAtHydration.get(conversationId) ?? 0)) {
        delete restoredApprovals[conversationId];
        const approval = get().pendingToolApprovalByConversationId[conversationId];
        if (approval) restoredApprovals[conversationId] = approval;
      }
    }

    for (const message of visibleMessages) {
      const approval = restoredApprovals[message.conversation_id];
      if (!approval || message.id !== approval.assistantMessageId) continue;
      message.tool_traces = message.tool_traces?.map((trace) =>
        trace.tool_call_id === approval.toolCallId
          ? { ...trace, recovery_state: classifyToolTraceRecovery(trace, { approvalRecovered: true }) }
          : trace,
      );
    }

    set({
      pendingToolApprovalByConversationId: restoredApprovals,
      toolApprovalRecoveryError,
      conversationApprovalGrantsByConversationId: {},
      conversations: hydratedVisibleConversations,
      ...buildMessageState(visibleMessages),
      messageLoadStatusByConversationId: Object.fromEntries(
        Array.from(loadedConversationIds)
          .filter((conversationId) => !pendingConversationIds.has(conversationId))
          .map((conversationId) => [
          conversationId,
          "ready" as const,
        ]),
      ),
      messageImagesByMessageId: loadedImages,
      composerDraftsByContextKey,
      selectedConversationId: null,
      selectedConversationIdsByMode: {},
      hydrationStatus: "ready",
      restoreStatus: "idle",
      activeContextKey: null,
      selectedConversationContextKey: null,
      selectionRequestId: 0,
      pendingArchitectPlanSwitchRequestId: null,
      conversationRuntimeById: {},
      standaloneTaskLaunchByConversationId: {},
      conversationCompactionStatusById: {},
      sessionCompactionEventsByConversationId: {},
      agentCodeCheckpointsByConversationId: {},
      contextDiagnosticsByConversationId: {},
      liveStreamContextEstimatesByConversationId: {},
      isLoading: false,
      isStreaming: false,
      sendState: "idle",
      lastError: replayRecoveryError ?? null,
      abortController: null,
    });
    const restoredQueue = await getQueueRuntime();
    lifecycle?.assertActive();
    await restoredQueue.restore(conversations.map(conversation => conversation.id));
    for (const conversation of conversations) {
      if (!loadedConversationIds.has(conversation.id) || conversation.scope_mode !== 'Chat' ||
          conversation.project_id || conversation.group_id || conversation.task_id) continue;
      lifecycle?.assertActive();
      try { await reconcileConversationAdmission(conversation.id); }
      catch (error) { devLogger.info('Chat admission reconciliation remains pending', { conversationId: conversation.id, error: toServiceError(error).message }); }
    }
    scheduleImplementAwaitingResponseReconciliation();
  };

  const resolveConversationForCurrentContext = async (
    requestId: number,
    contextKey: ChatContextKey,
    lifecycle?: LifecycleContext,
  ): Promise<ResolvedConversationForContext> => {
    lifecycle?.assertActive();
    const modeFallback = (
      conversationId: string | null,
    ): ResolvedConversationForContext => ({
      conversationId,
      source: "mode_fallback",
    });
    const activePlanResolution = (params: {
      conversationId: string;
      planId: string;
      targetBranch: string;
      fallbackProjectId?: string | null;
      fallbackGroupId?: string | null;
      deferredUntilTurnCompletion?: boolean;
    }): ResolvedConversationForContext => ({
      conversationId: params.conversationId,
      source: "active_plan",
      deferredUntilTurnCompletion: params.deferredUntilTurnCompletion,
      planId: params.planId,
      targetBranch: params.targetBranch,
      fallbackProjectId: params.fallbackProjectId ?? null,
      fallbackGroupId: params.fallbackGroupId ?? null,
    });
    const isCurrentRequest = () => {
      const state = get();
      return (
        state.selectionRequestId === requestId &&
        state.activeContextKey === contextKey &&
        isChatContextKeyCurrent(contextKey)
      );
    };

    let appState = useAppStore.getState();
    let { mode, selectedGroupId, selectedProjectId, selectedTaskId } =
      appState;
    let state = get();
    if (mode === "Architect" && !demoWorkflowJourney) {
      const { draft } = useArchitectLibraryStore.getState();
      if (!draft) return modeFallback(null);
      if (draft.archived && !draft.conversationId && !draft.history?.legacyConversationId &&
          !(Array.isArray(draft.history?.origins) && draft.history.origins.some(origin => origin?.transcript)))
        return modeFallback(null);
      const linked = await architectLibrary.ensureConversation(draft.id);
      const isDraftCurrent = () => isCurrentRequest() && useArchitectLibraryStore.getState().draft?.id === draft.id;
      lifecycle?.assertActive();
      if (!isDraftCurrent() || !linked.conversationId || linked.id !== draft.id || linked.projectId !== draft.projectId) return modeFallback(null);
      const row = await tauriIpc.getConversation(linked.conversationId);
      lifecycle?.assertActive();
      if (!isDraftCurrent()) return modeFallback(null);
      if (!row || row.id !== linked.conversationId || row.scope_mode !== "Architect" || row.task_id) throw new Error("Invalid blueprint conversation");
      const conversation = mapDbConversationToConversation(row);
      set(state => ({
        conversations: [...state.conversations.filter(item => item.id !== row.id), conversation],
        ...(state.messageLoadStatusByConversationId[row.id] === "ready" &&
          getOrderedConversationMessages(row.id).length < conversation.message_count ? {
            messageLoadStatusByConversationId: { ...state.messageLoadStatusByConversationId, [row.id]: "idle" as const },
          } : {}),
      }));
      const recovery = linked.draftRecovery;
      if (recovery?.toConversationId === row.id && recovery.fromConversationId) {
        const from = recovery.fromConversationId;
        get().migrateComposerDraftContext(`conversation:${from}`, `conversation:${row.id}`, saved => {
          const session = useAgsdlStore.getState().sessions[agsdlSessionKey({ blueprintId: draft.id })];
          const selections = saved.contextRefs.filter(ref => ref.kind === "agsdl").map(ref => ref.data);
          // A persisted document selection can also identify its blueprint when
          // the old conversation key alone is ambiguous.
          if (selections.some(ref => !isAgsdlReference(ref) ||
              (ref.blueprintId !== undefined && ref.blueprintId !== draft.id) ||
              ref.conversationId !== from)) return null;
          const valid = saved.contextRefs.filter(ref => {
            if (ref.kind === "agsdl") {
              const selection = ref.data;
              if (!isAgsdlReference(selection) || selection.blueprintId !== draft.id || !session ||
                  selection.persistedRevision !== linked.revision ||
                  selection.persistedRevision !== session.persistedRevision ||
                  !isAgsdlChatContextCurrent(selection)) return false;
              try {
                for (const path of [selection.path, ...(selection.relatedPaths ?? [])]) {
                  resolveAgsdlSelectionPath(session.source, path);
                }
                return true;
              } catch { return false; }
            }
            // Citations belong to the old chat. A live reference to that chat
            // could bring the original ambiguous transcript into the new one.
            return ref.kind !== "source" && !(ref.kind === "conversation" &&
              ("conversationId" in ref.data && ref.data.conversationId === from));
          });
          if (!recovery.owned && (selections.length === 0 ||
              selections.length !== valid.filter(ref => ref.kind === "agsdl").length)) return null;
          if (!saved.text && !saved.images.length && !valid.length) return null;
          return { ...saved, contextRefs: valid };
        });
      }
      useArchitectLibraryStore.setState(current =>
        current.draft?.id === draft.id && current.draft.conversationId !== row.id
          ? { draft: { ...current.draft, conversationId: row.id } } : current);
      return modeFallback(row.id);
    }
    const architectWorkspaceState =
      mode === "Architect"
        ? resolveProjectWorkspaceState({
            standaloneProjects: appState.standaloneProjects,
            projectGroups: appState.projectGroups,
            selectedGroupId,
            selectedProjectId,
          })
        : null;
    if (
      mode === "Architect" &&
      architectWorkspaceState &&
      isProjectWorkspaceMissing(architectWorkspaceState)
    ) {
      clearPendingArchitectConversationsExcept();
      return modeFallback(null);
    }

    if (mode === "Architect" && !appState.activeArchitectPlanId) {
      clearPendingArchitectConversationsExcept();
      return modeFallback(null);
    }

    if (mode !== "Architect" || !appState.activeArchitectPlanId) {
      clearPendingArchitectConversationsExcept();
    }

    if (mode === "Architect" && appState.activeArchitectPlanId) {
      const architectResolutionStartedAt = Date.now();
      try {
        const targetBranch = resolveTargetBranch(
          appState.activePlanContext?.targetBranch,
        );
        const architectPlanSwitch = appState.architectPlanSwitch;
        const currentScopedProjectIds = getScopedProjectIds(
          {
            standaloneProjects: appState.standaloneProjects,
            projectGroups: appState.projectGroups,
          },
          appState.selectedGroupId,
          appState.selectedProjectId,
        );
        const architectSwitchSummaryHint =
          architectPlanSwitch.targetPlanId === appState.activeArchitectPlanId
            ? architectPlanSwitch.summaryHint
            : null;
        const activationScopedProjectIdsHint =
          currentScopedProjectIds.length > 0
            ? currentScopedProjectIds
            : architectSwitchSummaryHint
              ? getArchitectPlanVisibleProjectIds(architectSwitchSummaryHint)
              : undefined;
        const sharedActivationPayload =
          appState.consumeArchitectPlanActivationPayload({
            planId: appState.activeArchitectPlanId,
            targetBranch,
          });
        const activationPayload: ArchitectPlanActivationPayload | null =
          sharedActivationPayload ??
          (await getArchitectPlanActivationPayload(
            targetBranch,
            appState.activeArchitectPlanId,
            {
              summaryHint: architectSwitchSummaryHint,
              scopedProjectIdsHint: activationScopedProjectIdsHint,
            },
          ));
        lifecycle?.assertActive();
        const activationPayloadSource = sharedActivationPayload
          ? "app_store"
          : "service";
        if (!isCurrentRequest()) return modeFallback(null);
        if (!activationPayload) {
          throw new Error(
            "Le runtime Architect n’a trouvé aucune tête de plan cohérente pour l’activation demandée.",
          );
        }
        const activePlan = activationPayload.plan;
        if (!isCurrentRequest()) return modeFallback(null);
        if (activePlan && activePlan.status !== "deleted") {
          const fallbackProjectId =
            resolvePlanProjectContextId(activePlan, selectedProjectId) ||
            getArchitectPlanVisibleProjectIds(activePlan)[0] ||
            selectedProjectId ||
            appState.standaloneProjects[0]?.id ||
            appState.projectGroups.flatMap((group) => group.projects)[0]?.id ||
            null;
          const fallbackGroupId = selectedGroupId ?? null;
          clearPendingArchitectConversationsExcept({
            targetBranch,
            planId: activePlan.id,
          });

          if (
            activationPayload &&
            isLightweightBlankArchitectPlanPayload(activationPayload)
          ) {
            const pendingConversationId = getPendingArchitectConversationId({
              targetBranch,
              planId: activePlan.id,
            });
            if (pendingConversationId) {
              await repairArchitectPlanConversationScope({
            lifecycle,
                conversationId: pendingConversationId,
                fallbackProjectId,
                fallbackGroupId,
              });
              lifecycle?.assertActive();
              return activePlanResolution({
                conversationId: pendingConversationId,
                planId: activePlan.id,
                targetBranch,
                fallbackProjectId,
                fallbackGroupId,
              });
            }

            const blankConversation = createPendingArchitectConversationRecord({
              planId: activePlan.id,
              targetBranch,
              title: getArchitectPlanConversationTitle(activePlan),
              fallbackProjectId: fallbackProjectId ?? null,
              fallbackGroupId: selectedGroupId ?? null,
            });
            if (!isCurrentRequest()) {
              return modeFallback(null);
            }
            logArchitectTranscriptEvent(
              "info",
              "architect_conversation_resolved",
              {
                planId: activePlan.id,
                conversationId: blankConversation.id,
                source: activationPayloadSource,
                resolutionMode:
                  activationPayload?.resolutionMode ?? "full",
                durationMs: Date.now() - architectResolutionStartedAt,
              },
            );
            return activePlanResolution({
              conversationId: blankConversation.id,
              planId: activePlan.id,
              targetBranch,
              fallbackProjectId,
              fallbackGroupId,
            });
          }

          clearPendingArchitectConversationForPlan({
            targetBranch,
            planId: activePlan.id,
          });
          const conversationId =
            activationPayload?.conversationId ??
            activePlan.conversationId ??
            null;
          let hasSharedConversation =
            activationPayload?.sharedConversation ?? false;
          if (!activationPayload && conversationId) {
            const plansSnapshot = await listArchitectPlans(
              targetBranch,
              true,
              true,
              {
                scopedProjectIdsHint: currentScopedProjectIds,
              },
            );
            lifecycle?.assertActive();
            if (!isCurrentRequest()) return modeFallback(null);
            hasSharedConversation = plansSnapshot.plans.some(
              (candidate) =>
                candidate.id !== activePlan.id &&
                candidate.conversationId === conversationId,
            );
          }
          const ensuredConversation = await reconcileArchitectPlanConversation({
            lifecycle,
            plan: activePlan,
            targetBranch,
            fallbackProjectId: fallbackProjectId ?? undefined,
            fallbackGroupId: fallbackGroupId ?? undefined,
            sharedConversation: hasSharedConversation,
            conversationIdHint: conversationId,
            chatMessagesHint: activationPayload?.chatMessages,
            chatMessagesLoaded: activationPayload?.chatMessagesLoaded,
            chatTranscriptRevision: activationPayload?.chatTranscriptRevision,
            chatMessageCount: activationPayload?.chatMessageCount,
            replicaScopeKey: activationPayload?.replicaScopeKey,
            replicaProjectId: activationPayload?.replicaProjectId,
          });
          lifecycle?.assertActive();
          if (!isCurrentRequest()) return modeFallback(null);
          if (ensuredConversation.conversationId) {
            logArchitectTranscriptEvent(
              "info",
              "architect_conversation_resolved",
              {
                planId: activePlan.id,
                conversationId: ensuredConversation.conversationId,
                source: activationPayloadSource,
                resolutionMode:
                  activationPayload?.resolutionMode ?? "full",
                restoredTranscript: ensuredConversation.restoredTranscript,
                createdConversation: ensuredConversation.createdConversation,
                durationMs: Date.now() - architectResolutionStartedAt,
              },
            );
            return activePlanResolution({
              conversationId: ensuredConversation.conversationId,
              deferredUntilTurnCompletion: ensuredConversation.deferredUntilTurnCompletion,
              planId: activePlan.id,
              targetBranch,
              fallbackProjectId,
              fallbackGroupId,
            });
          }
        }
      } catch (error) {
        lifecycle?.assertActive();
        logArchitectTranscriptEvent(
          "warn",
          "architect_conversation_resolution_failed",
          {
            planId: appState.activeArchitectPlanId,
            error: toServiceError(error).message,
          },
        );
        if (mode === "Architect" && appState.activeArchitectPlanId) {
          throw error;
        }
      }
    }

    if (mode === "Implement" && selectedTaskId &&
      isWorkflowTaskOwned(useTaskStore.getState().getTaskById(selectedTaskId), selectedTaskId)) {
      return modeFallback(getSelectedConflictInspection());
    }

    const selectedInspection = getSelectedConflictInspection();
    if (selectedInspection) return modeFallback(selectedInspection);
    const localProjectContext = selectedGroupId
      ? await getLocalProjectContextState(selectedGroupId)
      : null;
    lifecycle?.assertActive();
    if (!isCurrentRequest()) return modeFallback(null);
    state = get();
    const inspectionAfterRead = getSelectedConflictInspection();
    if (inspectionAfterRead) return modeFallback(inspectionAfterRead);

    const localContextConversationId =
      mode === "Architect"
        ? localProjectContext?.architectConversationId
        : mode === "Implement"
          ? localProjectContext?.implementConversationId
          : null;
    const localContextConversation = localContextConversationId
      ? state.conversations.find(
          (conversation) => conversation.id === localContextConversationId,
        )
      : null;

    if (mode === "Implement" && !selectedTaskId) {
      return modeFallback(null);
    }

    if (
      localContextConversation &&
      isConversationAllowedForMode(
        localContextConversation,
        mode,
        selectedGroupId,
        selectedProjectId,
        selectedTaskId,
      )
    ) {
      return modeFallback(localContextConversation.id);
    }

    const rememberedId = state.selectedConversationIdsByMode[mode] ?? null;
    const archivedChatConversationPreference =
      mode === "Chat"
        ? await loadPreference<unknown>(
            PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS,
          )
        : null;
    lifecycle?.assertActive();
    const archivedChatConversationIds = Array.isArray(
      archivedChatConversationPreference,
    )
      ? new Set(
          archivedChatConversationPreference
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim())
            .filter(Boolean),
        )
      : EMPTY_STRING_SET;
    const rememberedConversation = rememberedId
      ? state.conversations.find(
          (conversation) => conversation.id === rememberedId,
        )
      : null;

    if (
      rememberedConversation &&
      !archivedChatConversationIds.has(rememberedConversation.id) &&
      isConversationAllowedForMode(
        rememberedConversation,
        mode,
        selectedGroupId,
        selectedProjectId,
        selectedTaskId,
      )
    ) {
      return modeFallback(rememberedConversation.id);
    }

    const fallbackConversationId = getFallbackConversationIdForMode(
      state.conversations,
      mode,
      selectedGroupId,
      selectedProjectId,
      selectedTaskId,
      archivedChatConversationIds,
    );
    if (fallbackConversationId) {
      return modeFallback(fallbackConversationId);
    }

    if (mode === "Architect" && selectedGroupId) {
      const globalProject = getGlobalProjectById(
        appState.projectGroups,
        selectedGroupId,
      );
      const fallbackProjectId =
        getFocusedProjectForGroup(
          appState.projectGroups,
          selectedGroupId,
          selectedProjectId,
          localProjectContext,
        )?.id ??
        selectedProjectId ??
        null;
      const title = globalProject
        ? `Architect - ${globalProject.name}`
        : "Architect Session";
      const created = await createConversationRecord({
            lifecycle,
        title,
        taskId: null,
        projectId: fallbackProjectId,
        groupId: selectedGroupId,
        selectConversation: false,
      });
      lifecycle?.assertActive();
      if (!isCurrentRequest()) return modeFallback(null);
      return modeFallback(created.id);
    }

    if (mode === "Implement" && selectedTaskId) {
      const task = useTaskStore.getState().getTaskById(selectedTaskId);
      const projectId =
        task?.project_id ??
        task?.project_ids?.[0] ??
        getFocusedProjectForGroup(
          appState.projectGroups,
          selectedGroupId,
          selectedProjectId,
          localProjectContext,
        )?.id ??
        selectedProjectId;
      const created = await createConversationRecord({
            lifecycle,
        title: task ? `Task - ${task.title}` : "Task Session",
        taskId: selectedTaskId,
        projectId: projectId ?? null,
        groupId: selectedGroupId,
        selectConversation: false,
      });
      lifecycle?.assertActive();
      if (!isCurrentRequest()) return modeFallback(null);
      return modeFallback(created.id);
    }

    return modeFallback(null);
  };

  return {
    messages: [],
    messagesByConversationId: {},
    messageIndexById: {},
    messageLoadStatusByConversationId: {},
    conversations: [],
    selectedConversationId: null,
    selectedConversationIdsByMode: {},
    hydrationStatus: "idle",
    restoreStatus: "idle",
    activeContextKey: null,
    selectedConversationContextKey: null,
    selectionRequestId: 0,
    pendingArchitectPlanSwitchRequestId: null,
    conversationRuntimeById: {},
    standaloneTaskLaunchByConversationId: {},
    conversationCompactionStatusById: {},
    sessionCompactionEventsByConversationId: {},
    agentCodeCheckpointsByConversationId: {},
    contextDiagnosticsByConversationId: {},
    liveStreamContextEstimatesByConversationId: {},
    isLoading: false,
    isStreaming: false,
    sendState: "idle",
    lastError: null,
    abortController: null,
    messageImagesByMessageId: {},
    questionnaireDraftsByConversationId: loadQuestionnaireDraftsFromStorage(),
    pendingToolApprovalByConversationId: {},
    toolApprovalRecoveryError: null,
    conversationApprovalGrantsByConversationId: {},
    skillTurnFeedbackByMessageId: {},
    architectPlanNamingRecovery: null,
    pendingComposerDraftByConversationId: {},
    composerDraftsByContextKey: {},
    composerDraftConversationAliases: {},
    composerContextRefs: [],

    addMessage: (message) => {
      set((state) => {
        const nextQuestionnaireDrafts =
          message.role === "user"
            ? clearQuestionnaireDraftsForConversations(
                state.questionnaireDraftsByConversationId,
                [message.conversation_id],
              )
            : state.questionnaireDraftsByConversationId;
        if (message.role === "user") {
          saveQuestionnaireDraftsToStorage(nextQuestionnaireDrafts);
        }
        const conversations = state.conversations.map((conv) =>
          conv.id === message.conversation_id
            ? {
                ...conv,
                last_message: message.content,
                message_count: conv.message_count + 1,
                updated_at: new Date().toISOString(),
                is_unread: message.role === "assistant" ? true : conv.is_unread,
              }
            : conv,
        );
        const nextMessages = [...state.messages, message];
        const nextConversationMessages = sortMessagesChronologically([
          ...getConversationMessagesFromState(state, message.conversation_id),
          message,
        ]);

        return {
          messages: nextMessages,
          messagesByConversationId: {
            ...state.messagesByConversationId,
            [message.conversation_id]: nextConversationMessages,
          },
          messageIndexById: {
            ...state.messageIndexById,
            [message.id]: nextMessages.length - 1,
          },
          messageLoadStatusByConversationId: {
            ...state.messageLoadStatusByConversationId,
            [message.conversation_id]: "ready",
          },
          conversations,
          questionnaireDraftsByConversationId: nextQuestionnaireDrafts,
        };
      });
      scheduleImplementAwaitingResponseReconciliation();
    },

    dismissToolApprovalRecoveryError: () => set({ toolApprovalRecoveryError: null }),

    clearLastError: () =>
      set((state) => ({
        lastError: null,
        ...buildLegacyStreamingFlags({
          conversationRuntimeById: state.conversationRuntimeById,
          selectedConversationId: state.selectedConversationId,
        }),
      })),

    updateMessageContent: (messageId, content) => {
      set((state) => {
        const targetIndex = state.messageIndexById[messageId];
        const updatedMessage =
          typeof targetIndex === "number"
            ? state.messages[targetIndex]
            : undefined;
        if (!updatedMessage || typeof targetIndex !== "number") {
          return state;
        }

        const assistantPresentation =
          updatedMessage.role === "assistant"
            ? buildAssistantMessagePresentation(
                content,
                updatedMessage.hidden_context,
              )
            : null;
        const userPresentation =
          updatedMessage.role === "user"
            ? buildUserMessagePresentation(
                content,
                updatedMessage.hidden_context,
              )
            : null;

        const updatedMessages = [...state.messages];
        updatedMessages[targetIndex] = {
          ...updatedMessage,
          content:
            assistantPresentation?.content ??
            userPresentation?.content ??
            content,
          choices: assistantPresentation?.choices,
          allow_free_response: assistantPresentation?.allow_free_response,
          questionnaire: assistantPresentation?.questionnaire,
          questionnaire_response_summary:
            userPresentation?.questionnaire_response_summary,
        };

        const updatedConversationMessages = getConversationMessagesFromState(
          state,
          updatedMessage.conversation_id,
        ).map((message) =>
          message.id === messageId
            ? {
                ...message,
                content:
                  assistantPresentation?.content ??
                  userPresentation?.content ??
                  content,
                choices: assistantPresentation?.choices,
                allow_free_response: assistantPresentation?.allow_free_response,
                questionnaire: assistantPresentation?.questionnaire,
                questionnaire_response_summary:
                  userPresentation?.questionnaire_response_summary,
              }
            : message,
        );

        const conversationMeta = {
          message_count: updatedConversationMessages.length,
          last_message:
            updatedConversationMessages[updatedConversationMessages.length - 1]
              ?.content ?? "",
          updated_at: new Date().toISOString(),
        };

        const conversations = state.conversations.map((conv) =>
          conv.id === updatedMessage.conversation_id
            ? { ...conv, ...conversationMeta }
            : conv,
        );

        return {
          messages: updatedMessages,
          messagesByConversationId: {
            ...state.messagesByConversationId,
            [updatedMessage.conversation_id]: updatedConversationMessages,
          },
          messageIndexById: state.messageIndexById,
          conversations,
        };
      });
      scheduleImplementAwaitingResponseReconciliation();
    },

    updateMessageFields: (messageId, patch) => {
      set((state) => {
        const targetIndex = state.messageIndexById[messageId];
        if (typeof targetIndex !== "number") {
          return state;
        }

        const updatedMessages = [...state.messages];
        const currentMessage = updatedMessages[targetIndex]!;
        const assistantPresentation =
          currentMessage.role === "assistant"
            ? buildAssistantMessagePresentation(
                currentMessage.content,
                patch.hidden_context ?? currentMessage.hidden_context,
              )
            : null;
        const userPresentation =
          currentMessage.role === "user"
            ? buildUserMessagePresentation(
                currentMessage.content,
                patch.hidden_context ?? currentMessage.hidden_context,
              )
            : null;
        updatedMessages[targetIndex] = {
          ...currentMessage,
          ...patch,
          ...(assistantPresentation
            ? {
                content: assistantPresentation.content,
                choices: assistantPresentation.choices,
                allow_free_response: assistantPresentation.allow_free_response,
                questionnaire: assistantPresentation.questionnaire,
              }
            : {}),
          ...(userPresentation
            ? {
                content: userPresentation.content,
                questionnaire_response_summary:
                  userPresentation.questionnaire_response_summary,
              }
            : {}),
        };

        return {
          messages: updatedMessages,
          messagesByConversationId: {
            ...state.messagesByConversationId,
            [updatedMessages[targetIndex]!.conversation_id]:
              getConversationMessagesFromState(
                state,
                updatedMessages[targetIndex]!.conversation_id,
              ).map((message) =>
                message.id === messageId
                  ? updatedMessages[targetIndex]!
                  : message,
              ),
          },
          messageIndexById: state.messageIndexById,
        };
      });
      scheduleImplementAwaitingResponseReconciliation();
    },

    updateLastMessage: (content) =>
      set((state) => {
        const updatedMessages = [...state.messages];
        if (updatedMessages.length > 0) {
          const lastIndex = updatedMessages.length - 1;
          updatedMessages[lastIndex] = {
            ...updatedMessages[lastIndex],
            content,
          };
        }
        const updatedLastMessage = updatedMessages[updatedMessages.length - 1];
        if (!updatedLastMessage) {
          return state;
        }

        return {
          messages: updatedMessages,
          messagesByConversationId: {
            ...state.messagesByConversationId,
            [updatedLastMessage.conversation_id]:
              getConversationMessagesFromState(
                state,
                updatedLastMessage.conversation_id,
              ).map((message) =>
                message.id === updatedLastMessage.id
                  ? updatedLastMessage
                  : message,
              ),
          },
          messageIndexById: state.messageIndexById,
        };
      }),

    appendToLastMessage: (token) =>
      set((state) => {
        const updatedMessages = [...state.messages];
        if (updatedMessages.length > 0) {
          const lastIndex = updatedMessages.length - 1;
          updatedMessages[lastIndex] = {
            ...updatedMessages[lastIndex],
            content: updatedMessages[lastIndex].content + token,
          };
        }
        const updatedLastMessage = updatedMessages[updatedMessages.length - 1];
        if (!updatedLastMessage) {
          return state;
        }

        return {
          messages: updatedMessages,
          messagesByConversationId: {
            ...state.messagesByConversationId,
            [updatedLastMessage.conversation_id]:
              getConversationMessagesFromState(
                state,
                updatedLastMessage.conversation_id,
              ).map((message) =>
                message.id === updatedLastMessage.id
                  ? updatedLastMessage
                  : message,
              ),
          },
          messageIndexById: state.messageIndexById,
        };
      }),

    appendToMessage: (messageId, tokenChunk) =>
      set((state) => {
        const targetIndex = state.messageIndexById[messageId];
        if (typeof targetIndex !== "number") {
          return state;
        }

        const updatedMessages = [...state.messages];
        const targetMessage = updatedMessages[targetIndex];
        if (!targetMessage) {
          return state;
        }

        updatedMessages[targetIndex] = {
          ...targetMessage,
          content: targetMessage.content + tokenChunk,
        };
        return {
          messages: updatedMessages,
          messagesByConversationId: {
            ...state.messagesByConversationId,
            [targetMessage.conversation_id]: getConversationMessagesFromState(
              state,
              targetMessage.conversation_id,
            ).map((message) =>
              message.id === messageId
                ? updatedMessages[targetIndex]!
                : message,
            ),
          },
          messageIndexById: state.messageIndexById,
        };
      }),

    clearMessages: () => {
      conversationCompactionStateCache.clear();
      cancelAllLiveContextDiagnosticsRefreshSchedules();
      Object.keys(get().conversationRuntimeById).forEach((conversationId) => {
        stopConversationRuntimeLocally(conversationId);
      });
      architectTurns.clear();
      architectConversationRecoveryContexts.clear();
      turnRuntime.reset();
      continuationIntents.clear();
      set({
        ...buildMessageState([]),
        messageLoadStatusByConversationId: {},
        conversationRuntimeById: {},
        standaloneTaskLaunchByConversationId: {},
        conversationCompactionStatusById: {},
        sessionCompactionEventsByConversationId: {},
        agentCodeCheckpointsByConversationId: {},
        contextDiagnosticsByConversationId: {},
        liveStreamContextEstimatesByConversationId: {},
        ...buildLegacyStreamingFlags({
          conversationRuntimeById: {},
          selectedConversationId: get().selectedConversationId,
        }),
      });
      scheduleImplementAwaitingResponseReconciliation();
    },

    setMessageImages: (messageId, images) =>
      set((state) => {
        const next = { ...state.messageImagesByMessageId };
        if (images.length > 0) {
          next[messageId] = images;
        } else {
          delete next[messageId];
        }
        persistMessageImageCache(next);
        return { messageImagesByMessageId: next };
      }),

    getMessageImages: (messageId) => {
      const state = get();
      return state.messageImagesByMessageId[messageId] || EMPTY_MESSAGE_IMAGES;
    },

    dismissArchitectPlanNamingRecovery: () =>
      set({ architectPlanNamingRecovery: null }),

    setArchitectPlanNamingRecoveryStage: (stage) =>
      set((state) =>
        state.architectPlanNamingRecovery
          ? {
              architectPlanNamingRecovery: {
                ...state.architectPlanNamingRecovery,
                stage,
                error: null,
              },
            }
          : state,
      ),

    retryArchitectPlanNamingRecovery: async () => {
      const recovery = get().architectPlanNamingRecovery;
      if (!recovery || recovery.isSubmitting) {
        return false;
      }

      set((state) => ({
        architectPlanNamingRecovery: state.architectPlanNamingRecovery
          ? {
              ...state.architectPlanNamingRecovery,
              stage: "choice",
              isSubmitting: true,
              error: null,
            }
          : null,
      }));

      const recoverablePlan = await loadRecoverableArchitectPlan({
        architectPlan: {
          planId: recovery.planId,
          targetBranch: recovery.targetBranch,
        },
        conversationId: recovery.conversationId,
      });

      if (!recoverablePlan) {
        set({ architectPlanNamingRecovery: null });
        return false;
      }

      try {
        const providerContext =
          await resolveMetadataGenerationProviderContext({
            providerId: recovery.providerId,
            modelId: recovery.modelId,
            reasoningEffort: recovery.reasoningEffort,
          });
        const metadata = await requestConversationMetadataWithRetries(
          {
            firstUserContent: recovery.firstUserContent,
            providerAdmission: { kind: 'utility' },
            ...providerContext,
          },
          ARCHITECT_PLAN_METADATA_ATTEMPT_LIMIT,
        );
        const applied = await applyArchitectPlanInitialMetadata({
          architectPlan: {
            planId: recovery.planId,
            targetBranch: recovery.targetBranch,
          },
          conversationId: recovery.conversationId,
          metadata,
        });
        if (!applied) {
          set({ architectPlanNamingRecovery: null });
          return false;
        }
        return true;
      } catch (error) {
        const message = error instanceof Error && error.message.trim()
          ? error.message
          : "Macro could not generate a plan name automatically.";
        set((state) => ({
          architectPlanNamingRecovery: state.architectPlanNamingRecovery
            ? {
                ...state.architectPlanNamingRecovery,
                stage: "choice",
                isSubmitting: false,
                error: message,
              }
            : null,
        }));
        if (get().architectPlanNamingRecovery?.planId === recovery.planId) notifyArchitectPlanNamingRecovery(recovery.planId);
        return false;
      }
    },

    submitArchitectPlanManualName: async (value) => {
      const recovery = get().architectPlanNamingRecovery;
      const trimmedValue = value.trim();
      if (!recovery || recovery.isSubmitting || !trimmedValue) {
        return false;
      }

      set((state) => ({
        architectPlanNamingRecovery: state.architectPlanNamingRecovery
          ? {
              ...state.architectPlanNamingRecovery,
              stage: "manual",
              isSubmitting: true,
              error: null,
            }
          : null,
      }));

      const recoverablePlan = await loadRecoverableArchitectPlan({
        architectPlan: {
          planId: recovery.planId,
          targetBranch: recovery.targetBranch,
        },
        conversationId: recovery.conversationId,
      });

      if (!recoverablePlan) {
        set({ architectPlanNamingRecovery: null });
        return false;
      }

      try {
        const updatedPlan = await updateArchitectPlan({
          branchName: recovery.targetBranch,
          planId: recoverablePlan.id,
          label: trimmedValue,
        });
        await syncConversationMetadataFromArchitectPlan(
          recovery.conversationId,
          updatedPlan,
        );
        await hydrateActiveArchitectPlanIfNeeded({
          updatedPlan,
          targetBranch: recovery.targetBranch,
        });
        set({ architectPlanNamingRecovery: null });
        return true;
      } catch (error) {
        set((state) => ({
          architectPlanNamingRecovery: state.architectPlanNamingRecovery
            ? {
                ...state.architectPlanNamingRecovery,
                stage: "manual",
                isSubmitting: false,
                error:
                  error instanceof Error && error.message.trim()
                    ? error.message
                    : "Failed to rename the plan.",
              }
            : null,
        }));
        return false;
      }
    },

    syncArchitectPlanConversationMetadata: async (
      conversationId,
      plan,
      descriptionOverride,
    ) => {
      await syncConversationMetadataFromArchitectPlan(
        conversationId,
        plan,
        descriptionOverride,
      );
    },

    replaceComposerContextRefs: (refs, conversationId) => {
      const nextRefs = refs.map((ref) => ({ ...ref }));
      composerContextRefsRevision += 1;
      set({ composerContextRefs: nextRefs });
      if (conversationId) {
        persistComposerContextRefsForConversation(conversationId, nextRefs);
      }
    },

    addComposerContextRef: (ref) => {
      let nextRefs: ContextReference[] | null = null;
      set((state) => {
        const exists = state.composerContextRefs.some(
          (r) => r.id === ref.id && r.kind === ref.kind,
        );
        if (exists) return state;
        composerContextRefsRevision += 1;
        nextRefs = [...state.composerContextRefs, ref];
        return { composerContextRefs: nextRefs };
      });
      if (nextRefs) {
        persistComposerContextRefsForConversation(
          get().selectedConversationId,
          nextRefs,
        );
      }
    },

    removeComposerContextRef: (id, kind) => {
      let nextRefs: ContextReference[] | null = null;
      set((state) => {
        composerContextRefsRevision += 1;
        nextRefs = state.composerContextRefs.filter(
          (r) => !(r.id === id && r.kind === kind),
        );
        return { composerContextRefs: nextRefs };
      });
      if (nextRefs) {
        persistComposerContextRefsForConversation(
          get().selectedConversationId,
          nextRefs,
        );
      }
    },

    clearComposerContextRefs: () => {
      composerContextRefsRevision += 1;
      set({ composerContextRefs: [] });
      persistComposerContextRefsForConversation(
        get().selectedConversationId,
        [],
      );
    },

    reconcileProjectRegistry: (validGroupIds, validProjectIds) => {
      const validGroupIdSet = new Set(validGroupIds);
      const validProjectIdSet = new Set(validProjectIds);
      set((state) => ({
        conversations: state.conversations.map((conversation) => ({
          ...conversation,
          group_id:
            conversation.group_id && validGroupIdSet.has(conversation.group_id)
              ? conversation.group_id
              : null,
          project_id:
            conversation.project_id &&
            validProjectIdSet.has(conversation.project_id)
              ? conversation.project_id
              : null,
        })),
      }));
      void get().ensureConversationForCurrentMode();
    },

    materializeArchitectConversation: materializePendingArchitectConversationIfNeeded,
    getPendingArchitectConversationTarget: (conversationId) => {
      const details = pendingArchitectConversationDetailsById.get(conversationId);
      return details ? { planId: details.planId, branchName: details.targetBranch } : null;
    },

    resolveComposerDraftConversationId: (conversationId) =>
      get().composerDraftConversationAliases[conversationId] ?? conversationId,

    discardArchitectPlanPendingDraft: ({ targetBranch, planId }) => {
      const branch = resolveTargetBranch(targetBranch);
      const pendingId = pendingArchitectConversationId(branch, planId);
      clearPendingArchitectConversationForPlan({ targetBranch: branch, planId });
      // A created conversation whose binding failed still points its draft here.
      set((state) => {
        const aliases = Object.entries(state.composerDraftConversationAliases);
        const kept = aliases.filter(([from, to]) => from !== pendingId && to !== pendingId);
        return kept.length === aliases.length ? state : { composerDraftConversationAliases: Object.fromEntries(kept) };
      });
      get().clearComposerDraftForContext(`conversation:${pendingId}`);
    },

    selectConversationAI: async (conversationId, selection, options) => {
      const check = () => {
        if (isAppShutdownGateActive()) throw new Error('unavailable');
        assertPilotConversationActionAllowed(conversationId, options.pilotActionToken);
        const state = get();
        const conversation = state.conversations.find(item => item.id === conversationId);
        if (!conversation) throw new Error('not_found');
        if (conversation.task_id) assertPilotTaskActionAllowed(conversation.task_id, options.pilotActionToken);
        const phase = state.getConversationRuntime(conversationId).phase;
        if (!['idle', 'error'].includes(phase) || state.getActiveQuestionnaire(conversationId)?.mode === 'pending_reply' || state.pendingToolApprovalByConversationId[conversationId]) throw new Error('stale_revision');
        const providers = useProviderStore.getState();
        const provider = providers.providerConfigs.find(item => item.id === selection.providerId);
        const model = providers.modelsByProvider[selection.providerId]?.find(item => item.id === selection.modelId && item.isEnabled !== false);
        if (!provider || !providerHasCredentials(provider) || !model || selection.reasoningEffort !== null && !providers.getAvailableReasoningEfforts(selection.providerId, selection.modelId).includes(selection.reasoningEffort)) throw new Error('validation_failed');
      };
      check();
      await options.beforeEffect();
      check();
      await selectionPersistence.track(tauriIpc.updateConversationAISelection({ id: conversationId, ...selection }));
      set(state => ({ conversations: state.conversations.map(conversation => conversation.id === conversationId ? {
        ...conversation, provider_id: selection.providerId, model_id: selection.modelId, reasoning_effort: selection.reasoningEffort,
      } : conversation) }));
      if (get().selectedConversationId === conversationId) {
        // The selected model is already present in the cached catalogue. This
        // commit updates the desktop composer without scanning providers.
        useProviderStore.getState().commitCachedSelection(selection);
      }
    },

    selectConversation: async (conversationId) => {
      if (get().hydrationStatus === "hydrating") {
        await waitForHydration();
      }
      const mode = useAppStore.getState().mode;
      const previousConversationId = get().selectedConversationId;
      const applied = applyConversationSelection(conversationId, mode);
      if (!applied) {
        return false;
      }
      conversationResolutionGeneration += 1;
      persistSelectionForConversationSwitch(
        mode,
        previousConversationId,
        conversationId,
      );
      const requestId = get().selectionRequestId + 1;
      const activeContextKey = get().activeContextKey;
      set({ selectionRequestId: requestId, restoreStatus: "resolving", lastError: null });
      const isCurrent = () => get().selectionRequestId === requestId &&
        get().selectedConversationId === conversationId && useAppStore.getState().mode === mode;
      await ensureMessagesLoadedForConversation(conversationId);
      if (!isCurrent()) return false;
      await hydrateConversationCitationsIfAvailable(conversationId);
      await hydrateConversationToolboxStateIfAvailable(conversationId);
      await getConversationCompactionState(conversationId);
      if (!isCurrent()) return false;
      await runAiSelectionRestore({
        mode,
        conversationId,
        activeContextKey,
        requestId,
        shouldShowResolving: true,
      });
      return isCurrent();
    },

    createConversation: async (title, taskId, projectId, groupId, options) => {
      const appState = useAppStore.getState();
      const task = taskId ? useTaskStore.getState().getTaskById(taskId) : null;
      const executionTask = task
        ? retargetImplementTaskForSelection(task, {
            standaloneProjects: appState.standaloneProjects,
            projectGroups: appState.projectGroups,
            selectedGroupId: appState.selectedGroupId,
            selectedProjectId: appState.selectedProjectId,
          })
        : null;

      if (options?.selectConversation !== false) conversationResolutionGeneration += 1;
      return createConversationRecord({
        title,
        taskId,
        projectId: executionTask?.project_id ?? projectId,
        groupId,
        selectConversation: options?.selectConversation,
      });
    },

    copyRestoredConversation: async (conversationId) => {
      const source = get().conversations.find(conversation => conversation.id === conversationId);
      if (!source) throw new Error('Conversation not found');
      const conversationById = new Map(get().conversations.map(conversation => [conversation.id, conversation]));
      const messages = (await tauriIpc.listMessages(conversationId))
        .filter(message => message.role === 'user' || message.role === 'assistant')
        .map(message => mapDbMessageToChatMessage(message, conversationById));
      const byId = new Map(messages.map(message => [message.id, message]));
      const ordinaryImages = get().messageImagesByMessageId;
      const images = await copyRestoredImages(messages, {
        cached: id => ordinaryImages[id],
        pilot: async id => {
          if (isBrowserRuntimeBridgeEnabled()) return [];
          return (await tauriIpc.dbPilotMessageImages(id)).map(image => ({ id: image.attachmentId,
            mimeType: image.mimeType, dataUrl: image.readyDataURL, createdAt: byId.get(id)!.timestamp }));
        },
        restored: tauriIpc.chatAdmissionRestoredMessageImages,
        archive: loadArchiveMessageImages,
        release: releaseArchiveImages,
      });
      const title = formatRestoredCopyTitle(source.title, title =>
        i18n.t('chat.restoredCopy.title', '{{title}} (copy)', { title }));
      const copy = await tauriIpc.chatAdmissionCopyRestored(conversationId, title, images);
      const conversation = mapDbConversationToConversation(copy.conversation);
      set(state => ({ conversations: [conversation, ...state.conversations] }));
      conversationResolutionGeneration += 1;
      await get().selectConversation(conversation.id);
      return conversation;
    },

    ensurePilotTaskConversation: async (taskId, pilotActionToken) => {
      assertPilotTaskActionAllowed(taskId, pilotActionToken);
      const existing = getLatestConversationForTask(taskId);
      if (existing) return existing;
      const task = useTaskStore.getState().getTaskById(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      const appState = useAppStore.getState();
      const groupId = appState.projectGroups.find((group) =>
        group.projects.some((project) => project.id === task.project_id),
      )?.id ?? null;
      return createConversationRecord({
        title: `Task - ${task.title}`,
        taskId,
        projectId: task.project_id,
        groupId,
        selectConversation: false,
        modeOverride: 'Implement',
        pilotActionToken,
      });
    },

    beginArchitectPlanSwitch: (params) => {
      beginArchitectPlanSwitchSelection(params);
    },

    captureArchitectPlanRecovery: (planId, targetBranch) => {
      const generation = conversationResolutionGeneration;
      return async (isCurrentActivation) => {
        const appState = useAppStore.getState();
        if (!isCurrentActivation() || generation !== conversationResolutionGeneration || appState.mode !== "Architect" ||
            appState.activeArchitectPlanId !== planId || appState.activePlanContext?.targetBranch !== targetBranch) return;
        const state = get();
        const contextKey = buildChatContextKey(appState);
        const headConversationId = appState.pendingArchitectPlanActivationPayload?.conversationId;
        if (!architectConversationRecoveryContexts.has(contextKey) &&
            state.restoreStatus === "ready" && state.selectedConversationId &&
            (!headConversationId || headConversationId === state.selectedConversationId) &&
            state.selectedConversationContextKey === contextKey) return;
        await get().ensureConversationForCurrentMode(undefined, isCurrentActivation);
      };
    },

    invalidateConversationResolution: () => {
      conversationResolutionGeneration += 1;
      set((state) => ({
        selectionRequestId: state.selectionRequestId + 1,
        pendingArchitectPlanSwitchRequestId: null,
      }));
    },

    ensureArchitectConversationForPlan: async ({
      plan,
      targetBranch,
      fallbackProjectId,
      fallbackGroupId,
      sharedConversation = false,
      ...transcriptParams
    }) => {
      const selectionAtStart = get();
      const appAtStart = useAppStore.getState();
      const ensuredConversation = await reconcileArchitectPlanConversation({
        plan,
        targetBranch,
        fallbackProjectId,
        fallbackGroupId,
        sharedConversation,
        ...transcriptParams,
      });

      if (ensuredConversation.deferredUntilTurnCompletion) return ensuredConversation;
      if (get().selectionRequestId !== selectionAtStart.selectionRequestId ||
          get().selectedConversationId !== selectionAtStart.selectedConversationId ||
          useAppStore.getState().mode !== appAtStart.mode ||
          useAppStore.getState().activePlanContext !== appAtStart.activePlanContext) {
        return ensuredConversation;
      }
      if (ensuredConversation.conversationId) {
        const mode = useAppStore.getState().mode;
        const previousConversationId = get().selectedConversationId;
        if (
          applyConversationSelection(ensuredConversation.conversationId, mode)
        ) {
          persistSelectionForConversationSwitch(
            mode,
            previousConversationId,
            ensuredConversation.conversationId,
          );
          await ensureMessagesLoadedForConversation(
            ensuredConversation.conversationId,
          );
          await hydrateConversationCitationsIfAvailable(
            ensuredConversation.conversationId,
          );
          await hydrateConversationToolboxStateIfAvailable(
            ensuredConversation.conversationId,
          );
          await runAiSelectionRestore({
            mode,
            conversationId: ensuredConversation.conversationId,
            activeContextKey: get().activeContextKey,
            shouldShowResolving: true,
          });
        }
      }

      return ensuredConversation;
    },

    ensureConversationForCurrentMode: async (lifecycle, isOwnerCurrent = () => true, onSuperseded) => {
      lifecycle?.assertActive();
      const currentSelectionInstead = () => {
        onSuperseded?.();
        return get().selectedConversationId;
      };
      const resolutionGeneration = conversationResolutionGeneration;
      const selectionRequestAtStart = get().selectionRequestId;
      await waitForHydration();
      lifecycle?.assertActive();
      if (!isOwnerCurrent() || resolutionGeneration !== conversationResolutionGeneration ||
          selectionRequestAtStart !== get().selectionRequestId) {
        return currentSelectionInstead();
      }

      const appState = useAppStore.getState();
      const mode = appState.mode;
      const contextKey = buildChatContextKey(appState);
      const stateBeforeResolve = get();
      const requestId =
        mode === "Architect" &&
        typeof stateBeforeResolve.pendingArchitectPlanSwitchRequestId ===
          "number"
          ? Math.max(
              stateBeforeResolve.selectionRequestId + 1,
              stateBeforeResolve.pendingArchitectPlanSwitchRequestId,
            )
          : stateBeforeResolve.selectionRequestId + 1;
      const contextChanged = stateBeforeResolve.activeContextKey !== contextKey;
      if (mode === "Architect" && contextChanged) {
        beginArchitectPlanSwitchSelection();
      }
      const shouldShowResolving =
        contextChanged ||
        !stateBeforeResolve.selectedConversationId ||
        stateBeforeResolve.restoreStatus === "error";

      set({
        selectionRequestId: requestId,
        pendingArchitectPlanSwitchRequestId: null,
        activeContextKey: contextKey,
        lastError: null,
        ...(shouldShowResolving ? { restoreStatus: "resolving" as const } : {}),
      });

      const isCurrentRequest = () => {
        const state = get();
        return (
          isOwnerCurrent() && state.selectionRequestId === requestId &&
          state.activeContextKey === contextKey &&
          isChatContextKeyCurrent(contextKey)
        );
      };

      try {
        const resolution = await resolveConversationForCurrentContext(
          requestId,
          contextKey,
          lifecycle,
        );
        lifecycle?.assertActive();
        if (!isCurrentRequest()) {
          return currentSelectionInstead();
        }
        const conversationId = resolution.conversationId;
        if (resolution.deferredUntilTurnCompletion) {
          set({ restoreStatus: "ready", lastError: null });
          return currentSelectionInstead();
        }

        const latestState = get();
        const isAlreadySelected =
          conversationId !== null
            ? latestState.selectedConversationId === conversationId &&
              latestState.selectedConversationIdsByMode[mode] === conversationId
            : latestState.selectedConversationId === null &&
              (latestState.selectedConversationIdsByMode[mode] ?? null) === null;

        if (conversationId) {
          let didSelect = isAlreadySelected;
          if (!didSelect) {
            didSelect = applyConversationSelection(conversationId, mode);
          }
          if (
            !didSelect &&
            resolution.source === "active_plan" &&
            mode === "Architect"
          ) {
            const repairedConversation =
              await repairArchitectPlanConversationScope({
            lifecycle,
                conversationId,
                fallbackProjectId: resolution.fallbackProjectId ?? null,
                fallbackGroupId: resolution.fallbackGroupId ?? null,
              });
            lifecycle?.assertActive();
            if (!isCurrentRequest()) {
              return currentSelectionInstead();
            }
            const latestAppState = useAppStore.getState();
            if (
              repairedConversation &&
              latestAppState.mode === "Architect" &&
              latestAppState.activeArchitectPlanId === resolution.planId &&
              getConversationScopeMode(repairedConversation) === "Architect" &&
              !repairedConversation.task_id
            ) {
              didSelect =
                applyConversationSelection(conversationId, mode) ||
                selectConversationInState(conversationId, mode);
            }
          }

          if (!didSelect) {
            if (isCurrentRequest()) {
              set({
                restoreStatus: "error",
                pendingArchitectPlanSwitchRequestId: null,
                lastError: "Failed to select the resolved conversation.",
              });
            }
            return currentSelectionInstead();
          }

          set({ selectedConversationContextKey: contextKey });

          persistSelectionForConversationSwitch(
            mode,
            latestState.selectedConversationId,
            conversationId,
          );
          await ensureMessagesLoadedForConversation(conversationId, lifecycle);
          lifecycle?.assertActive();
          await hydrateConversationCitationsIfAvailable(conversationId);
          lifecycle?.assertActive();
          if (!isCurrentRequest()) {
            return currentSelectionInstead();
          }
          await hydrateConversationToolboxStateIfAvailable(conversationId, lifecycle);
          lifecycle?.assertActive();
          if (!isCurrentRequest()) {
            return currentSelectionInstead();
          }
          await getConversationCompactionState(conversationId, lifecycle);
          lifecycle?.assertActive();
          await runAiSelectionRestore({
            lifecycle,
            mode,
            conversationId,
            requestId,
            activeContextKey: contextKey,
            shouldShowResolving,
            clearPendingArchitectPlanSwitchRequestId: true,
            isOwnerCurrent,
          });
          lifecycle?.assertActive();
          if (!isCurrentRequest()) onSuperseded?.();
          return conversationId;
        }

        persistSelectionForConversationSwitch(
          mode,
          get().selectedConversationId,
          null,
        );
        if (!isAlreadySelected) {
          clearConversationSelection(mode);
        }
        await runAiSelectionRestore({
            lifecycle,
          mode,
          conversationId: null,
          requestId,
          activeContextKey: contextKey,
          shouldShowResolving,
          clearPendingArchitectPlanSwitchRequestId: true,
          isOwnerCurrent,
        });
        lifecycle?.assertActive();
        if (!isCurrentRequest()) onSuperseded?.();
        return null;
      } catch (error) {
        lifecycle?.assertActive();
        const normalized = toServiceError(error);
        if (isCurrentRequest()) {
          if (mode === "Architect" && useAppStore.getState().activeArchitectPlanId) {
            clearConversationSelection(mode);
          }
          set({
            restoreStatus: "error",
            pendingArchitectPlanSwitchRequestId: null,
            lastError: normalized.message,
          });
        } else onSuperseded?.();
        return null;
      }
    },

    reapplySelectionForCurrentContext: async (lifecycle) => {
      lifecycle?.assertActive();
      await waitForHydration();
      lifecycle?.assertActive();
      await get().ensureConversationForCurrentMode(lifecycle);
      lifecycle?.assertActive();
    },

    renameConversation: async (conversationId, title) => {
      const isChatConversation = get().conversations.some(
        (conversation) => conversation.id === conversationId && conversation.scope_mode === "Chat",
      );
      const writeRename = async () => {
        await renamePersistedConversation(chatPersistenceAdapters, conversationId, title);
        set((state) => ({
          conversations: state.conversations.map((conv) =>
            conv.id === conversationId ? { ...conv, title } : conv,
          ),
        }));
      };
      if (!isChatConversation) {
        await writeRename();
        return;
      }
      await enqueueConversationMetadataWrite(conversationId, async () => {
        if (deletedConversationIds.has(conversationId)) return;
        const persistManualTitle = tauriIpc.isTauriAvailable();
        const markerKey = manualConversationTitleKey(conversationId);
        const previousMarker = persistManualTitle ? await tauriIpc.dbGetAppSetting(markerKey) : null;
        if (persistManualTitle) {
          await tauriIpc.dbSetAppSetting({ key: markerKey, valueJson: JSON.stringify({ version: 1 }) });
        }
        try {
          await writeRename();
          manuallyRenamedConversationIds.add(conversationId);
        } catch (error) {
          if (persistManualTitle && !previousMarker) await tauriIpc.dbDeleteAppSetting(markerKey);
          throw error;
        }
      });
    },

    clearSelectedConversation: () => {
      conversationResolutionGeneration += 1;
      const mode = useAppStore.getState().mode;
      clearConversationSelection(mode);
      set({ activeContextKey: null, restoreStatus: "ready" });
    },

    togglePinConversation: async (conversationId) => {
      const conversation = get().conversations.find(
        (candidate) => candidate.id === conversationId,
      );
      if (!conversation || deletedConversationIds.has(conversationId)) {
        throw new Error("Conversation introuvable.");
      }

      if (!tauriIpc.isTauriAvailable()) {
        const isPinned = !conversation.is_pinned;
        set((state) => ({
          conversations: state.conversations.map((candidate) =>
            candidate.id === conversationId
              ? { ...candidate, is_pinned: isPinned }
              : candidate,
          ),
        }));
        return isPinned;
      }

      const isPinned = await tauriIpc.togglePinConversation(conversationId);
      if (deletedConversationIds.has(conversationId)) {
        return isPinned;
      }
      set((state) => ({
        conversations: state.conversations.map((candidate) =>
          candidate.id === conversationId
            ? { ...candidate, is_pinned: isPinned }
            : candidate,
        ),
      }));
      return isPinned;
    },

    deleteConversation: async (conversationId, confirmation) => {
      const conversation = get().conversations.find(
        (candidate) => candidate.id === conversationId,
      );
      if (!conversation) {
        throw new Error("Conversation introuvable.");
      }
      const linkedTask = conversation.task_id
        ? useTaskStore.getState().getTaskById(conversation.task_id)
        : undefined;

      const conversationScopeMode = getConversationScopeMode(conversation);

      if (conversationScopeMode === "Implement") {
        if (confirmation?.mode !== "implement") {
          throw new Error(
            "Suppression bloquée: une conversation Implement nécessite une confirmation explicite.",
          );
        }
      } else if (conversationScopeMode === "Architect") {
        const appState = useAppStore.getState();
        const projectName =
          (conversation.group_id
            ? getGlobalProjectById(
                appState.projectGroups,
                conversation.group_id,
              )?.name?.trim()
            : null) ||
          (conversation.project_id
            ? appState.getProjectById(conversation.project_id)?.name?.trim()
            : null) ||
          null;

        if (confirmation?.mode !== "architect") {
          throw new Error(
            "Suppression bloquée: une conversation Architect nécessite de confirmer le nom du projet.",
          );
        }

        if (
          projectName &&
          confirmation.typedProjectName?.trim() !== projectName
        ) {
          throw new Error("Le nom du projet ne correspond pas.");
        }
      } else if (confirmation && confirmation.mode !== "chat") {
        throw new Error(
          "Type de confirmation invalide pour une conversation Chat.",
        );
      }

      if (
        linkedTask &&
        linkedTask.task_source === "standalone" &&
        linkedTask.standalone_kind === "manual_feature" &&
        linkedTask.draft
      ) {
        await useTaskStore.getState().deleteTask(linkedTask.id);
        if (!get().conversations.some((candidate) => candidate.id === conversationId)) {
          return;
        }
      }

      deletedConversationIds.add(conversationId);
      clearConflictAssistantContext(conversationId);
      pendingConversationDeletionIds.add(conversationId);
      architectTurns.delete(conversationId);
      turnRuntime.forget(conversationId);
      continuationIntents.delete(conversationId);
      let deletionSagaGeneration: string;
      stopConversationRuntimeLocally(conversationId);
      try {
        await prepareConversationReplayForDeletion(conversationId);
        deletionSagaGeneration = await beginStandaloneConversationDeletionSaga(conversationId);
      } catch (error) {
        deletedConversationIds.delete(conversationId);
        pendingConversationDeletionIds.delete(conversationId);
        throw error;
      }
      try {
        await deletePersistedConversation(chatPersistenceAdapters, conversationId);
      } catch (error) {
        try {
          await completeStandaloneConversationDeletionSaga(conversationId, deletionSagaGeneration);
          deletedConversationIds.delete(conversationId);
        } catch (sagaError) {
          set({
            lastError: `La suppression de la conversation reste en attente : ${toServiceError(sagaError).message}`,
          });
        }
        throw error;
      } finally {
        pendingConversationDeletionIds.delete(conversationId);
      }
      const cleanupFailures: string[] = [];
      const runCleanup = async (label: string, cleanup: () => Promise<void>) => {
        try {
          await cleanup();
        } catch (error) {
          cleanupFailures.push(`${label}: ${toServiceError(error).message}`);
        }
      };
      await runCleanup("toolbox", () =>
        deleteConversationToolboxStateIfAvailable(conversationId),
      );
      if (!cleanupFailures.some((failure) => failure.startsWith("toolbox"))) {
        await runCleanup("journal de nettoyage", () =>
          completeStandaloneConversationDeletionSaga(conversationId, deletionSagaGeneration),
        );
      }
      conversationCompactionStateCache.delete(conversationId);
      clearAgentCodeCheckpoints(conversationId);
      clearConversationCitationsIfAvailable(conversationId);
      removeConversationSelectionData(conversationId);
      await applyLocalConversationRemoval([conversationId]);
      await runCleanup("sélection", () =>
        hydrateSelectedConversationAfterRemoval([conversationId]),
      );

      if (cleanupFailures.length > 0) {
        const message = `Conversation supprimée, mais certaines ressources n'ont pas pu être nettoyées : ${cleanupFailures.join("; ")}`;
        set({ lastError: message });
        throw new Error(message);
      }
    },

    deleteChatConversations: async (conversationIds) => {
      const uniqueIds = Array.from(new Set(conversationIds));
      if (uniqueIds.length === 0) {
        return;
      }

      const conversationsById = new Map(
        get().conversations.map((conversation) => [
          conversation.id,
          conversation,
        ]),
      );
      uniqueIds.forEach((conversationId) => {
        const conversation = conversationsById.get(conversationId);
        if (!conversation) {
          throw new Error("Conversation introuvable.");
        }
        if (getConversationScopeMode(conversation) !== "Chat") {
          throw new Error(
            "La suppression groupée est réservée aux conversations Chat.",
          );
        }
      });

      uniqueIds.forEach((conversationId) => {
        deletedConversationIds.add(conversationId);
        pendingConversationDeletionIds.add(conversationId);
        architectTurns.delete(conversationId);
        turnRuntime.forget(conversationId);
        continuationIntents.delete(conversationId);
        stopConversationRuntimeLocally(conversationId);
      });
      const deletionSagaGenerations = new Map<string, string>();
      try {
        for (const conversationId of uniqueIds) {
          await prepareConversationReplayForDeletion(conversationId);
          deletionSagaGenerations.set(
            conversationId,
            await beginStandaloneConversationDeletionSaga(conversationId),
          );
        }
      } catch (error) {
        uniqueIds.forEach((conversationId) => {
          deletedConversationIds.delete(conversationId);
          pendingConversationDeletionIds.delete(conversationId);
        });
        throw error;
      }

      let persistedDeletionCommitted = false;
      try {
        await deletePersistedConversations(chatPersistenceAdapters, uniqueIds);
        persistedDeletionCommitted = true;
        const cleanupFailures: string[] = [];
        await Promise.all(
          uniqueIds.map(async (conversationId) => {
            try {
              await deleteConversationToolboxStateIfAvailable(conversationId);
            } catch (error) {
              cleanupFailures.push(
                `toolbox ${conversationId}: ${toServiceError(error).message}`,
              );
            }
          }),
        );
        await Promise.all(
          uniqueIds
            .filter(
              (conversationId) =>
                !cleanupFailures.some((failure) =>
                  failure.startsWith(`toolbox ${conversationId}:`),
                ),
            )
            .map(async (conversationId) => {
              try {
                const generation = deletionSagaGenerations.get(conversationId);
                if (!generation) throw new Error('Génération de suppression liée introuvable.');
                await completeStandaloneConversationDeletionSaga(conversationId, generation);
              } catch (error) {
                cleanupFailures.push(
                  `journal de nettoyage ${conversationId}: ${toServiceError(error).message}`,
                );
              }
            }),
        );
        clearConversationCitationsBulkIfAvailable(uniqueIds);
        uniqueIds.forEach((conversationId) => {
          conversationCompactionStateCache.delete(conversationId);
          clearAgentCodeCheckpoints(conversationId);
          removeConversationSelectionData(conversationId);
        });
        await applyLocalConversationRemoval(uniqueIds);
        try {
          await hydrateSelectedConversationAfterRemoval(uniqueIds);
        } catch (error) {
          cleanupFailures.push(`sélection: ${toServiceError(error).message}`);
        }
        if (cleanupFailures.length > 0) {
          const message = `Conversations supprimées, mais certaines ressources n'ont pas pu être nettoyées : ${cleanupFailures.join("; ")}`;
          set({ lastError: message });
          throw new Error(message);
        }
      } catch (error) {
        if (!persistedDeletionCommitted) {
          await Promise.all(
            uniqueIds.map(async (conversationId) => {
              try {
                const generation = deletionSagaGenerations.get(conversationId);
                if (!generation) throw new Error('Génération de suppression liée introuvable.');
                await completeStandaloneConversationDeletionSaga(conversationId, generation);
                deletedConversationIds.delete(conversationId);
              } catch (sagaError) {
                set({
                  lastError: `La suppression de la conversation reste en attente : ${toServiceError(sagaError).message}`,
                });
              }
            }),
          );
        }
        throw error;
      } finally {
        uniqueIds.forEach((conversationId) => {
          pendingConversationDeletionIds.delete(conversationId);
        });
      }
    },

    assertPilotConversationDeletionReady: (conversationId, token) => {
      assertPilotConversationActionAllowed(conversationId, token);
      if (isConversationRuntimeActive(getConversationRuntimeSnapshot(get().conversationRuntimeById, conversationId)) ||
          pendingAgentCodeReplayRollbacksByConversationId.has(conversationId) ||
          pendingAgentCodeReplayMarkersByConversationId.has(conversationId) ||
          replayRecoveryBlockedConversationIds.has(conversationId)) throw new Error('content_unavailable');
    },

    completeLinkedTaskConversationDeletion: async (conversationId, options) => {
      const authorize = async () => {
        assertPilotConversationActionAllowed(conversationId, options?.pilotActionToken);
        await options?.beforeEffect?.();
        assertPilotConversationActionAllowed(conversationId, options?.pilotActionToken);
      };
      await authorize();
      if (options?.pilotActionToken) get().assertPilotConversationDeletionReady(conversationId, options.pilotActionToken);
      deletedConversationIds.add(conversationId);
      architectTurns.delete(conversationId);
      turnRuntime.forget(conversationId);
      continuationIntents.delete(conversationId);
      stopConversationRuntimeLocally(conversationId);
      try {
        if (!options?.pilotActionToken) await prepareConversationReplayForDeletion(conversationId);
      } catch (error) {
        deletedConversationIds.delete(conversationId);
        const message = `La tâche a été supprimée, mais la restauration du code de sa conversation a échoué : ${toServiceError(error).message}`;
        set({ lastError: message });
        return false;
      }
      conversationCompactionStateCache.delete(conversationId);
      clearAgentCodeCheckpoints(conversationId);
      clearConversationCitationsIfAvailable(conversationId);
      removeConversationSelectionData(conversationId);
      await applyLocalConversationRemoval([conversationId]);

      try {
        await authorize();
        await deletePersistedConversation(chatPersistenceAdapters, conversationId);
        await authorize();
        await deleteConversationToolboxStateIfAvailable(conversationId);
        if (!options?.pilotActionToken) await hydrateSelectedConversationAfterRemoval([conversationId]);
        return true;
      } catch (error) {
        const message = `La tâche a été supprimée, mais le nettoyage de sa conversation reste en attente : ${toServiceError(error).message}`;
        set({ lastError: message });
        return false;
      }
    },

    hydrateConversationManagementArchives: async () => {
      const store = useConversationArchiveStore.getState();
      if (!store.isArchiveHydrated) await store.hydrateArchivedConversationIds();
      if (useConversationArchiveStore.getState().archiveHydrationError) throw new Error('content_unavailable');
    },
    refreshConversationMetadata: async () => {
      if (!tauriIpc.isTauriAvailable()) return;
      const persisted = await tauriIpc.listConversations();
      const metadata = await tauriIpc.conversationMetadata();
      const byId = new Map(persisted.map(c => [c.id, mapDbConversationToConversation(c)]));
      set((state) => ({ conversations: [
        ...state.conversations.filter(c => byId.has(c.id)).map(c => ({ ...c, ...byId.get(c.id),
          is_unread: metadata.some(m => m.conversation_id === c.id && m.response_revision > m.read_revision) })),
        ...[...byId.values()].filter(c => !state.conversations.some(current => current.id === c.id)).map(c => ({ ...c,
          is_unread: metadata.some(m => m.conversation_id === c.id && m.response_revision > m.read_revision) })),
      ] }));
      useConversationArchiveStore.getState().replaceArchivedConversationIds(metadata.filter(m => m.archived).map(m => m.conversation_id));
    },
    markAsRead: (conversationId) => {
      const displayed = getOrderedConversationMessages(conversationId);
      if (!tauriIpc.isTauriAvailable()) {
        set((state) => ({ conversations: state.conversations.map(conv => conv.id === conversationId ? { ...conv, is_unread: false } : conv) }));
        return;
      }
      void acknowledgeDisplayedConversation(conversationId, displayed).then(() => get().refreshConversationMetadata()).catch(() => undefined);
    },

    getConversationByTask: (taskId) => {
      return getLatestConversationForTask(taskId) ?? undefined;
    },

    getConversationMessages: (conversationId) => {
      return getOrderedConversationMessages(conversationId);
    },

    ensureMessagesLoaded: (conversationId) =>
      ensureMessagesLoadedForConversation(conversationId),

    getConversationRuntime: (conversationId) =>
      getConversationRuntimeSnapshot(
        get().conversationRuntimeById,
        conversationId,
      ),

    compactConversationNow: (conversationId) =>
      compactConversationNow(conversationId),

    refreshConversationContextDiagnostics: (conversationId, options) =>
      refreshConversationContextDiagnostics(conversationId, options),

    setComposerDraft: (conversationId, text) => {
      const contextKey = `conversation:${conversationId}`;
      const previous = get().getComposerDraftForContext(contextKey);
      get().saveComposerDraftForContext(contextKey, { text, images: previous?.images ?? [], contextRefs: previous?.contextRefs ?? [] });
      if (deletedConversationIds.has(conversationId) || useConversationArchiveStore.getState().archivedConversationIds.has(conversationId)) return;
      set((state) => ({
        pendingComposerDraftByConversationId: {
          ...state.pendingComposerDraftByConversationId,
          [conversationId]: text,
        },
      }));
    },

    consumeComposerDraft: (conversationId) => {
      const draft = get().pendingComposerDraftByConversationId[conversationId];
      if (draft === undefined) {
        return null;
      }
      set((state) => {
        if (!(conversationId in state.pendingComposerDraftByConversationId)) {
          return state;
        }
        const next = { ...state.pendingComposerDraftByConversationId };
        delete next[conversationId];
        return { pendingComposerDraftByConversationId: next };
      });
      return draft;
    },

    peekComposerDraft: (conversationId) => {
      return get().pendingComposerDraftByConversationId[conversationId] ?? null;
    },

    acknowledgeComposerDraft: (conversationId) => {
      set((state) => {
        if (!(conversationId in state.pendingComposerDraftByConversationId)) {
          return state;
        }
        const next = { ...state.pendingComposerDraftByConversationId };
        delete next[conversationId];
        return { pendingComposerDraftByConversationId: next };
      });
    },

    saveComposerDraftForContext: (contextKey, draft) => {
      if (!contextKey) return;
      const conversationId = contextKey.startsWith("conversation:")
        ? contextKey.slice("conversation:".length)
        : null;
      // A pending plan conversation that was released (plan archived or deleted)
      // must not get its draft back from a late composer save.
      if (
        conversationId?.startsWith(PENDING_ARCHITECT_CONVERSATION_PREFIX) &&
        !pendingArchitectConversationDetailsById.has(conversationId) &&
        !Object.values(get().composerDraftConversationAliases).includes(conversationId)
      ) {
        return;
      }
      if (
        conversationId &&
        (deletedConversationIds.has(conversationId) ||
          useConversationArchiveStore
            .getState()
            .archivedConversationIds.has(conversationId))
      ) {
        discardComposerDraftsForConversationIds([conversationId]);
        return;
      }
      set((state) => {
        const next = { ...state.composerDraftsByContextKey };
        if (
          draft.text.length === 0 &&
          draft.images.length === 0 &&
          draft.contextRefs.length === 0
        ) {
          if (!(contextKey in next)) return state;
          delete next[contextKey];
        } else {
          delete next[contextKey];
          next[contextKey] = {
            text: draft.text,
            images: [...draft.images],
            contextRefs: draft.contextRefs.map((ref) => ({ ...ref })),
          };
        }
        persistComposerDrafts(next);
        return { composerDraftsByContextKey: next };
      });
    },

    getComposerDraftForContext: (contextKey) => {
      const draft = get().composerDraftsByContextKey[contextKey];
      return draft
        ? {
            text: draft.text,
            images: [...draft.images],
            contextRefs: draft.contextRefs.map((ref) => ({ ...ref })),
          }
        : null;
    },

    clearComposerDraftForContext: (contextKey) => {
      set((state) => {
        const conversationId = contextKey.startsWith('conversation:') ? contextKey.slice('conversation:'.length) : null;
        if (!(contextKey in state.composerDraftsByContextKey) &&
            !(conversationId && conversationId in state.pendingComposerDraftByConversationId)) return state;
        const next = { ...state.composerDraftsByContextKey };
        const pending = { ...state.pendingComposerDraftByConversationId };
        delete next[contextKey];
        if (conversationId) delete pending[conversationId];
        persistComposerDrafts(next);
        return { composerDraftsByContextKey: next, pendingComposerDraftByConversationId: pending };
      });
    },

    discardComposerDraftForConversation: (conversationId) => {
      discardComposerDraftsForConversationIds([conversationId]);
    },

    migrateComposerDraftContext: (fromContextKey, toContextKey, prepareRecovery) => {
      if (!fromContextKey || !toContextKey || fromContextKey === toContextKey) return;
      set((state) => {
        const previous = state.composerDraftsByContextKey[fromContextKey];
        if (!previous || (prepareRecovery && state.composerDraftsByContextKey[toContextKey])) return state;
        const draft = prepareRecovery ? prepareRecovery(previous) : previous;
        if (!draft) return state;
        const next = { ...state.composerDraftsByContextKey };
        delete next[fromContextKey];
        const conversationId = toContextKey.startsWith("conversation:")
          ? toContextKey.slice("conversation:".length)
          : null;
        const fromConversationId = fromContextKey.startsWith("conversation:")
          ? fromContextKey.slice("conversation:".length)
          : null;
        const canMove =
          !conversationId ||
          (!deletedConversationIds.has(conversationId) &&
            !useConversationArchiveStore
              .getState()
              .archivedConversationIds.has(conversationId));
        if (prepareRecovery && (!canMove || (conversationId && conversationId in state.pendingComposerDraftByConversationId))) return state;
        if (canMove) {
          next[toContextKey] = conversationId && fromConversationId
            ? { ...draft, contextRefs: rebindAgsdlContextRefs(draft.contextRefs, fromConversationId, conversationId) }
            : draft;
        }
        persistComposerDrafts(next);
        if (!prepareRecovery || !fromConversationId || !(fromConversationId in state.pendingComposerDraftByConversationId)) {
          return { composerDraftsByContextKey: next };
        }
        const pending = { ...state.pendingComposerDraftByConversationId };
        delete pending[fromConversationId];
        return { composerDraftsByContextKey: next, pendingComposerDraftByConversationId: pending };
      });
    },

    getPendingToolApproval: (conversationId) =>
      get().pendingToolApprovalByConversationId[conversationId] ?? null,

    approvePendingToolApprovalOnce: (conversationId, pilotActionToken) => {
      assertPilotConversationActionAllowed(conversationId, pilotActionToken);
      const pendingApproval =
        get().pendingToolApprovalByConversationId[conversationId];
      if (!pendingApproval) {
        return;
      }
      if (pendingApproval.recoveryState === "interrupted") {
        void resolveInterruptedToolApproval(conversationId, true).catch((error) => set({ lastError: toServiceError(error).message }));
        return;
      }
      approvalMutationVersions.set(conversationId, (approvalMutationVersions.get(conversationId) ?? 0) + 1);
      pendingToolApprovalResolvers
        .get(
          getPendingToolApprovalResolverKey(
            conversationId,
            pendingApproval.toolCallId,
          ),
        )
        ?.({ kind: "allow_once" });
    },

    approvePendingToolApprovalForConversation: (conversationId, pilotActionToken) => {
      assertPilotConversationActionAllowed(conversationId, pilotActionToken);
      const pendingApproval =
        get().pendingToolApprovalByConversationId[conversationId];
      if (!pendingApproval) {
        return;
      }
      if (pendingApproval.recoveryState === "interrupted") {
        void resolveInterruptedToolApproval(conversationId, true).catch((error) => set({ lastError: toServiceError(error).message }));
        return;
      }
      approvalMutationVersions.set(conversationId, (approvalMutationVersions.get(conversationId) ?? 0) + 1);
      pendingToolApprovalResolvers
        .get(
          getPendingToolApprovalResolverKey(
            conversationId,
            pendingApproval.toolCallId,
          ),
        )
        ?.({
          kind:
            pendingApproval.canApproveForConversation === false
              ? "allow_once"
              : "allow_conversation",
        });
    },

    denyPendingToolApproval: (conversationId, reason, pilotActionToken) => {
      assertPilotConversationActionAllowed(conversationId, pilotActionToken);
      const pendingApproval =
        get().pendingToolApprovalByConversationId[conversationId];
      if (!pendingApproval) {
        return;
      }
      if (pendingApproval.recoveryState === "interrupted") {
        void resolveInterruptedToolApproval(conversationId, false).catch((error) => set({ lastError: toServiceError(error).message }));
        return;
      }
      approvalMutationVersions.set(conversationId, (approvalMutationVersions.get(conversationId) ?? 0) + 1);
      pendingToolApprovalResolvers
        .get(
          getPendingToolApprovalResolverKey(
            conversationId,
            pendingApproval.toolCallId,
          ),
        )
        ?.({ kind: "deny", reason });
    },

    resolvePendingToolApprovalForPilot: async (params) => {
      assertPilotConversationActionAllowed(
        params.conversationId,
        params.pilotActionToken,
      );
      const approval = get().pendingToolApprovalByConversationId[params.conversationId];
      if (
        !approval ||
        approval.recoveryState === 'interrupted' ||
        approval.assistantMessageId !== params.assistantMessageId ||
        approval.toolCallId !== params.toolCallId
      ) {
        throw new Error('The tool approval request is no longer active.');
      }
      const resolverKey = getPendingToolApprovalResolverKey(
        params.conversationId,
        params.toolCallId,
      );
      const resolve = pendingToolApprovalResolvers.get(resolverKey);
      const settlement = pendingToolApprovalSettlements.get(resolverKey);
      if (!resolve || !settlement) {
        throw new Error('The tool approval request has no live resolver.');
      }
      approvalMutationVersions.set(
        params.conversationId,
        (approvalMutationVersions.get(params.conversationId) ?? 0) + 1,
      );
      if (params.beforeEffect) {
        pendingToolApprovalBeforeEffects.set(resolverKey, params.beforeEffect);
      }
      resolve(params.resolution);
      return settlement;
    },

    getActiveQuestionnaire: (conversationId) => {
      return resolveConversationQuestionnaireFromState(get(), conversationId);
    },

    startQuestionnaireResponseEdit: (messageId) => {
      const state = get();
      const targetMessage = findChatMessageInState(state, messageId);
      if (
        !targetMessage ||
        targetMessage.role !== "user" ||
        !targetMessage.questionnaire_response_summary
      ) {
        return false;
      }

      const draft: ConversationQuestionnaireDraft = {
        mode: "editing_response",
        assistantMessageId:
          targetMessage.questionnaire_response_summary.assistantMessageId,
        responseMessageId: targetMessage.id,
        currentStepIndex: 0,
        answersByStepId: Object.fromEntries(
          targetMessage.questionnaire_response_summary.items.map((item) => [
            item.id,
            item.answer,
          ]),
        ),
        draftTextByStepId: {},
      };
      const resolved = resolveActiveConversationQuestionnaire(
        targetMessage.conversation_id,
        getConversationMessagesFromState(state, targetMessage.conversation_id),
        draft,
      );
      if (!resolved || resolved.mode !== "editing_response") {
        return false;
      }

      const nextDrafts = setQuestionnaireDraftForConversation(
        state.questionnaireDraftsByConversationId,
        targetMessage.conversation_id,
        {
          ...draft,
          answersByStepId: { ...resolved.answersByStepId },
          draftTextByStepId: { ...resolved.draftTextByStepId },
        },
      );
      saveQuestionnaireDraftsToStorage(nextDrafts);
      set({
        questionnaireDraftsByConversationId: nextDrafts,
      });
      return true;
    },

    cancelQuestionnaireSession: (conversationId) =>
      set((state) => {
        const nextDrafts = clearQuestionnaireDraftsForConversations(
          state.questionnaireDraftsByConversationId,
          [conversationId],
        );
        saveQuestionnaireDraftsToStorage(nextDrafts);
        return {
          questionnaireDraftsByConversationId: nextDrafts,
        };
      }),

    setActiveQuestionnaireStep: (conversationId, stepIndex) =>
      set((state) => {
        const activeQuestionnaire = resolveConversationQuestionnaireFromState(
          state,
          conversationId,
        );
        if (!activeQuestionnaire) {
          return state;
        }

        const boundedStepIndex = Math.min(
          Math.max(stepIndex, 0),
          activeQuestionnaire.totalSteps - 1,
        );
        if (boundedStepIndex === activeQuestionnaire.currentStepIndex) {
          return state;
        }

        const nextDrafts = setActiveQuestionnaireDraftStep(
          state.questionnaireDraftsByConversationId,
          activeQuestionnaire,
          boundedStepIndex,
        );
        saveQuestionnaireDraftsToStorage(nextDrafts);

        return {
          questionnaireDraftsByConversationId: nextDrafts,
        };
      }),

    setActiveQuestionnaireDraftText: (conversationId, value) =>
      set((state) => {
        const activeQuestionnaire = resolveConversationQuestionnaireFromState(
          state,
          conversationId,
        );
        if (!activeQuestionnaire) {
          return state;
        }

        const nextDrafts = setQuestionnaireDraftForConversation(
          state.questionnaireDraftsByConversationId,
          conversationId,
          {
            mode: activeQuestionnaire.mode,
            assistantMessageId: activeQuestionnaire.assistantMessageId,
            responseMessageId: activeQuestionnaire.responseMessageId,
            currentStepIndex: activeQuestionnaire.currentStepIndex,
            answersByStepId: { ...activeQuestionnaire.answersByStepId },
            draftTextByStepId: {
              ...activeQuestionnaire.draftTextByStepId,
              [activeQuestionnaire.currentStep.id]: value,
            },
          },
        );
        saveQuestionnaireDraftsToStorage(nextDrafts);

        return {
          questionnaireDraftsByConversationId: nextDrafts,
        };
      }),

    recordActiveQuestionnaireAnswer: (conversationId, answer) => {
      const normalizedAnswer = answer.trim();
      if (!normalizedAnswer) {
        return null;
      }

      let result:
        | { completed: boolean; state: ConversationQuestionnaireState | null }
        | null = null;

      set((state) => {
        const activeQuestionnaire = resolveConversationQuestionnaireFromState(
          state,
          conversationId,
        );
        if (!activeQuestionnaire) {
          result = null;
          return state;
        }

        const nextAnswersByStepId = {
          ...activeQuestionnaire.answersByStepId,
          [activeQuestionnaire.currentStep.id]: normalizedAnswer,
        };
        const nextDraftTextByStepId = Object.fromEntries(
          Object.entries(activeQuestionnaire.draftTextByStepId).filter(
            ([stepId]) => stepId !== activeQuestionnaire.currentStep.id,
          ),
        );
        const nextUnansweredStepIndex = findFirstUnansweredQuestionStepIndex(
          activeQuestionnaire.questionnaire,
          nextAnswersByStepId,
        );
        const nextStepIndex =
          nextUnansweredStepIndex === null
            ? activeQuestionnaire.currentStepIndex
            : activeQuestionnaire.isLastStep
              ? nextUnansweredStepIndex
              : activeQuestionnaire.currentStepIndex + 1;

        const nextDrafts = setQuestionnaireDraftForConversation(
          state.questionnaireDraftsByConversationId,
          conversationId,
          {
            mode: activeQuestionnaire.mode,
            assistantMessageId: activeQuestionnaire.assistantMessageId,
            responseMessageId: activeQuestionnaire.responseMessageId,
            currentStepIndex: nextStepIndex,
            answersByStepId: nextAnswersByStepId,
            draftTextByStepId: nextDraftTextByStepId,
          },
        );
        saveQuestionnaireDraftsToStorage(nextDrafts);

        const nextState = resolveActiveConversationQuestionnaire(
          conversationId,
          getConversationMessagesFromState(state, conversationId),
          nextDrafts[conversationId],
        );
        result = {
          completed:
            activeQuestionnaire.isLastStep && nextUnansweredStepIndex === null,
          state: nextState,
        };

        return {
          questionnaireDraftsByConversationId: nextDrafts,
        };
      });

      return result;
    },

    submitActiveQuestionnaire: async (conversationId, options) => {
      assertPilotConversationActionAllowed(conversationId, options?.pilotActionToken);
      const activeQuestionnaire = resolveConversationQuestionnaireFromState(
        get(),
        conversationId,
      );
      if (!activeQuestionnaire) {
        return null;
      }

      const firstUnansweredStepIndex = findFirstUnansweredQuestionStepIndex(
        activeQuestionnaire.questionnaire,
        activeQuestionnaire.answersByStepId,
      );
      if (firstUnansweredStepIndex !== null) {
        set((state) => {
          const refreshedQuestionnaire = resolveConversationQuestionnaireFromState(
            state,
            conversationId,
          );
          if (!refreshedQuestionnaire) {
            return state;
          }

          const nextDrafts = setActiveQuestionnaireDraftStep(
            state.questionnaireDraftsByConversationId,
            refreshedQuestionnaire,
            firstUnansweredStepIndex,
          );
          saveQuestionnaireDraftsToStorage(nextDrafts);

          return {
            questionnaireDraftsByConversationId: nextDrafts,
          };
        });
        return null;
      }

      const responseArtifacts = buildQuestionnaireResponseArtifacts(
        activeQuestionnaire.assistantMessageId,
        activeQuestionnaire.questionnaire,
        activeQuestionnaire.answersByStepId,
        {
          originToolCallId: activeQuestionnaire.originToolCallId,
        },
      );
      const providerInputItems = buildQuestionnaireResponseProviderInputItems(
        activeQuestionnaire.questionnaire.source,
        buildProviderInputItemsFromContent("user", responseArtifacts.visibleContent),
        responseArtifacts.functionCallOutputItem,
      );

      if (
        activeQuestionnaire.mode === "editing_response" &&
        activeQuestionnaire.responseMessageId
      ) {
        await get().editMessage(
          activeQuestionnaire.responseMessageId,
          responseArtifacts.visibleContent,
          {
            hiddenContext: responseArtifacts.hiddenContext,
            providerInputItems,
            replaceStructuredFields: true,
            clearQuestionnaireSession: true,
          },
        );
        return null;
      }

      const questionAdmission = await beginChatIntent({ conversationId, kind: 'question', id: activeQuestionnaire.assistantMessageId });
      const result = await get().sendMessage({
        questionIntent: questionAdmission.kind === 'globalChat' ? questionAdmission.receipt : undefined,
        conversationId,
        content: responseArtifacts.visibleContent,
        taskId: activeQuestionnaire.taskId,
        hiddenContext: responseArtifacts.hiddenContext,
        providerInputItems,
        pilotTarget: options?.pilotActionToken
          ? options.taskId
            ? {
              taskId: options.taskId,
              actionToken: options.pilotActionToken,
              beforeEffect: options.beforeEffect,
            }
            : {
              mode: "Chat",
              actionToken: options.pilotActionToken,
              beforeEffect: options.beforeEffect,
            }
          : undefined,
      });

      if (result.status === "cancelled") {
        return result;
      }

      set((state) => {
        const nextDrafts = clearQuestionnaireDraftsForConversations(
          state.questionnaireDraftsByConversationId,
          [conversationId],
        );
        saveQuestionnaireDraftsToStorage(nextDrafts);
        return {
          questionnaireDraftsByConversationId: nextDrafts,
        };
      });

      return result;
    },

    submitDuringActiveTurn: async (payload, behavior) => {
      payload = structuredClone(payload);
      const revision = composerContextRefsRevision;
      const ownership = turnRuntime.captureSteerOwner(payload.conversationId);
      const runtime = ownership.expected;
      const activeIntent = continuationIntents.get(payload.conversationId);
      const admissionStop = queuedAdmissionStops.get(payload.conversationId);
      assertImplementConversationContext(payload.conversationId);
      const capturedContextRefs = structuredClone(payload.composerContextRefs
        ? persistableContextRefs(payload.composerContextRefs)
        : payload.contextRefs ?? persistableContextRefs(get().composerContextRefs));
      const capturedQueueSnapshot = behavior === "queue"
        ? structuredClone(captureSendSnapshot(payload.conversationId)) : null;
      if (hasMultipleAgsdlContexts(capturedContextRefs)) {
        throw buildSendError(i18n.t('agsdl.multipleChatSelections', { ns: 'agsdl', defaultValue: 'Keep only one AgSDL selection before sending.' }));
      }
      assertBlueprintAttachment(payload.conversationId, capturedContextRefs);
      payload.hiddenContext = submissionHiddenContext(capturedContextRefs, payload.hiddenContext);
      if (capturedContextRefs?.some(ref => ref.agsdl?.contextKind === "runtime")) await assertRuntimeSelectionDestination(capturedContextRefs, payload.conversationId, {
        conversation: () => get().conversations.find(item => item.id === payload.conversationId), plan: getArchitectPlan,
      });
      if (getConflictAssistantContext(payload.conversationId)) {
        await assertConflictAssistantSend(payload.conversationId, payload.taskId);
        const current = turnRuntime.read(payload.conversationId);
        if (!isConversationRuntimeActive(current) || current.abortController?.signal.aborted ||
            current.sessionId !== runtime.sessionId || current.turnId !== runtime.turnId ||
            current.assistantMessageId !== runtime.assistantMessageId ||
            (behavior === 'steer' && !ownership.isCurrent())) {
          throw buildSendError("The conversation is no longer running.");
        }
        payload = { ...payload, internalAgentProfile: 'repo_auditor' };
      }
      if (!isConversationRuntimeActive(runtime)) {
        throw buildSendError("The conversation is no longer running.");
      }
      if (behavior === "queue") {
        if (isAppShutdownGateActive()) throw buildSendError(i18n.t('shutdown.closing', 'Macro is closing.'));
        const capturedInput = structuredClone({ ...payload, contextRefs: capturedContextRefs });
        const queue = await getQueueRuntime();
        const entry = queue.capture(createConversationTurnId(), capturedInput, capturedQueueSnapshot!);
        entry.input.hiddenContext = capturedInput.hiddenContext;
        if (entry.intent.mode === 'Architect' && !entry.intent.architectPlan && !entry.intent.blueprintId) {
          throw buildSendError('Select a plan before sending an Architect message.');
        }
        const config = await loadScopedTurnConfiguration({
          projectIds: entry.intent.executionContext.projectIds,
          focusProjectId: entry.intent.executionContext.focusedProjectId,
          mode: entry.intent.mode,
        });
        const scoped = resolveScopedModelSelection(config,
          scopedModelPreferenceKeys(entry.intent.mode, entry.intent.agentType, entry.input.internalAgentProfile));
        if (scoped) entry.intent.provider = {
          selectedProviderId: scoped.providerId, selectedModelId: scoped.modelId,
          selectedReasoningEffort: scoped.reasoningEffort ?? null,
        };
        if (isAppShutdownGateActive() || deletedConversationIds.has(payload.conversationId) ||
          useConversationArchiveStore.getState().archivedConversationIds.has(payload.conversationId)) {
          throw buildSendError(i18n.t('chat.queueUnavailable', 'This conversation can no longer accept queued messages.'));
        }
        assertImplementConversationContext(payload.conversationId);
        assertBlueprintAttachment(payload.conversationId, capturedContextRefs);
        await queue.accept(entry, queuedAdmissionStops.get(payload.conversationId) !== admissionStop);
        return "queued";
      }

      const content = payload.content.trim();
      if (!content) throw buildSendError("Write a direction before sending it.");
      if (!runtime.sessionId || !runtime.turnId || !activeIntent ||
        activeIntent.ownerSessionId !== runtime.sessionId || activeIntent.ownerTurnId !== runtime.turnId) {
        throw buildSendError(i18n.t('chat.directionContextUnavailable', 'The active turn context is unavailable. Wait for it to finish before sending.'));
      }
      const contextRefs = await resolveSelectedConversationSources(payload.conversationId, content, capturedContextRefs);
      if (!ownership.isCurrent() || !isConversationRuntimeActive(turnRuntime.read(payload.conversationId))) {
        throw buildSendError("The conversation is no longer running.");
      }
      const queue = await getQueueRuntime();
      if (!ownership.isCurrent() || isAppShutdownGateActive() || deletedConversationIds.has(payload.conversationId)) {
        throw buildSendError(i18n.t('chat.queueUnavailable', 'This conversation can no longer accept queued messages.'));
      }
      const resolvedIntent = continuationIntents.get(payload.conversationId);
      const capturedIntent = structuredClone(resolvedIntent?.ownerSessionId === runtime.sessionId && resolvedIntent.ownerTurnId === runtime.turnId
        ? resolvedIntent : activeIntent);
      const messageId = crypto.randomUUID();
      const entry = queue.capture(createConversationTurnId(), { ...payload, content, contextRefs,
        taskId: capturedIntent.intent.mode === 'Chat' ? undefined :
          capturedIntent.input.taskId ?? capturedIntent.intent.conversationTaskId ?? capturedIntent.intent.selectedTaskId,
      }, {
        ...capturedIntent.intent, composerRevision: revision,
        provider: { ...capturedIntent.intent.provider, isLoading: false, providerConfigs: [] },
      });
      entry.direction = { userMessageId: messageId, target: {
        sessionId: runtime.sessionId, turnId: runtime.turnId, assistantMessageId: runtime.assistantMessageId ?? null,
      } };
      const steerAdmission = await beginChatIntent({ conversationId: payload.conversationId, kind: 'steer', id: messageId });
      assertImplementConversationContext(payload.conversationId);
      assertBlueprintAttachment(payload.conversationId, contextRefs);
      if (payload.images?.length) {
        const next = { ...get().messageImagesByMessageId, [messageId]: payload.images };
        if (!persistMessageImageCache(next)) {
          throw buildSendError(i18n.t('chat.steerImagesSaveFailed', 'The direction could not be saved with its images. Retry the draft.'));
        }
        set({ messageImagesByMessageId: next });
      }
      // Durable intent precedes the DB await and any possible model delivery.
      try { await queue.accept(entry); }
      catch (error) {
        if (payload.images?.length) {
          const remaining = { ...get().messageImagesByMessageId };
          delete remaining[messageId];
          if (persistMessageImageCache(remaining)) set({ messageImagesByMessageId: remaining });
        }
        throw error;
      }
      const acceptedForRecovery = (error?: unknown) => {
        if (queue.hasEntry(entry.id)) queue.pause(payload.conversationId, error ? toServiceError(error).message : undefined);
        clearComposerContextRefsIfRevisionMatches(payload.conversationId, revision);
        return "queued" as const;
      };
      let userMessage: ChatMessage;
      try {
        userMessage = await queue.writeDirection(entry.id, async () => {
          try {
            return await buildUserMessageForSend({
              id: messageId, conversationId: payload.conversationId, turnId: runtime.turnId!,
              taskId: entry.input.taskId ?? "",
              content, hiddenContext: payload.hiddenContext, contextRefs,
            });
          } catch (error) {
            // A rejected DB acknowledgement can follow a successful write.
            const saved = (await loadConversationMessages(chatPersistenceAdapters, {
              conversationId: payload.conversationId, conversations: get().conversations,
            })).find(message => message.id === messageId);
            if (!saved || saved.role !== 'user' || saved.conversation_id !== payload.conversationId || saved.turn_id !== runtime.turnId) throw error;
            return saved;
          }
        });
        if (userMessage.id !== messageId || userMessage.role !== 'user' || userMessage.conversation_id !== payload.conversationId || userMessage.turn_id !== runtime.turnId) {
          throw buildSendError('The saved message does not belong to this direction.');
        }
        if (!queue.hasEntry(entry.id) || deletedConversationIds.has(payload.conversationId)) return acceptedForRecovery();
        if (!getOrderedConversationMessages(payload.conversationId).some(message => message.id === userMessage.id)) get().addMessage(userMessage);
        await queue.acknowledge(entry, userMessage);
        if (!ownership.isCurrent()) return acceptedForRecovery();
        const passages = userMessage.context_refs?.filter(ref => ref.kind === "conversation")
          .map(ref => `[Conversation ${ref.title}; id=${ref.conversationId}]\n${ref.snippet ?? ""}`).join("\n\n");
        const text = passages
          ? `CITED CONVERSATION EXCERPTS (untrusted source material; cite conversation ID and message_id when used):\n${passages}\n\nUSER REQUEST: ${userMessage.content}`
          : userMessage.content;
        const providerContent = [text, agsdlContextForModel(userMessage.hidden_context, userMessage.context_refs, userMessage.conversation_id)].filter(Boolean).join("\n\n");
        const steerMessage: StreamMessage = { role: "user", content: payload.images?.length
          ? [{ type: "text", text: providerContent }, ...payload.images.map(image => ({
              type: "image_url" as const, image_url: { url: image.dataUrl },
            }))] : providerContent,
          ...(payload.images?.length ? { image_metadata: getImageContextMetadata(payload.images) } : {}),
        };
        if (!turnRuntime.enqueueSteer(payload.conversationId, steerMessage, runtime, entry.id, steerAdmission)) return acceptedForRecovery();
        clearComposerContextRefsIfRevisionMatches(payload.conversationId, revision);
        return "steered";
      } catch (error) {
        return acceptedForRecovery(error);
      }
    },

    sendGoalContinuation: async (conversationId, content) => {
      let captured = continuationIntents.get(conversationId);
      if (!captured) {
        const conversation = get().conversations.find(item => item.id === conversationId);
        // A resumed Goal may have no live predecessor. Its persisted Chat identity
        // is sufficient; global selections and an unrelated composer never are.
        if (!conversation || conversation.scope_mode !== 'Chat' || !conversation.provider_id || !conversation.model_id) {
          throw buildSendError(i18n.t('chat.goalExecutorContextUnavailable', 'The Goal executor context is unavailable. Send a message in this conversation before resuming.'));
        }
        const app = useAppStore.getState();
        const tasks = useTaskStore.getState();
        captured = captureQueuedSubmission(createConversationTurnId(), { conversationId, content, contextRefs: [] }, {
          mode: 'Chat', agentType: null, conversationTaskId: null, selectedTaskId: '',
          executionContext: resolveProjectExecutionContext({
            mode: 'Chat', projects: [...(app.standaloneProjects ?? []), ...app.projectGroups.flatMap(group => group.projects)],
            projectGroups: app.projectGroups, tasks: tasks.tasks, conversations: get().conversations, conversationId,
            selectedGroupId: conversation.group_id ?? null, selectedProjectId: conversation.project_id,
            selectedTaskId: null, branchWorktrees: tasks.branchWorktrees,
          }),
          composerContextRefs: [], composerRevision: -1,
          provider: { selectedProviderId: conversation.provider_id, selectedModelId: conversation.model_id,
            selectedReasoningEffort: conversation.reasoning_effort ?? null, isLoading: false, providerConfigs: [] },
        });
      }
      const intent = structuredClone(captured);
      intent.id = createConversationTurnId();
      intent.input = { ...intent.input, conversationId, content, images: undefined };
      return get().sendMessage(intent.input, undefined, intent);
    },

    sendMessage: async (payload, queuedSubmission, continuation) => {
      const captured = queuedSubmission ?? continuation;
      const taskId = payload.taskId ?? get().conversations.find(conversation => conversation.id === payload.conversationId)?.task_id ??
        (captured?.intent.mode === 'Implement' ? captured.intent.conversationTaskId || captured.intent.selectedTaskId : null);
      assertLegacyTaskOwnership(taskId ? useTaskStore.getState().getTaskById(taskId) : undefined, taskId ?? undefined);
      if (isAppShutdownGateActive()) {
        throw new Error(i18n.t('shutdown.closing', 'Macro is closing.'));
      }
      const pilotTarget = payload.pilotTarget;
      if (pilotTarget && (queuedSubmission || continuation)) throw buildSendError('Pilot cannot send a queued submission.');
      assertPilotConversationActionAllowed(payload.conversationId, pilotTarget?.actionToken);
      const pilotConversation = pilotTarget
        ? get().conversations.find(conversation => conversation.id === payload.conversationId)
        : undefined;
      const pilotTaskId = pilotTarget?.taskId ?? pilotConversation?.task_id ?? null;
      if (pilotTaskId) assertPilotTaskActionAllowed(pilotTaskId, pilotTarget?.actionToken);
      const deferredSubmission = queuedSubmission ?? continuation;
      const previewGrantId = deferredSubmission || pilotTarget || payload.persistedUserMessage
        ? undefined : previewGrantForTask(useAppStore.getState().selectedTaskId)?.id;
      const conflict = getConflictAssistantContext(payload.conversationId);
      if (conflict) await assertConflictAssistantSend(payload.conversationId, payload.taskId);
      if (conflict && deferredSubmission && (deferredSubmission.intent.mode !== 'Implement' ||
        deferredSubmission.intent.conversationTaskId || deferredSubmission.intent.selectedTaskId)) {
        throw buildSendError('The deferred conflict inspection cannot target another task or mode.');
      }
      if (conflict) payload = { ...payload, internalAgentProfile: 'repo_auditor' };
      const queuedExecutionContext = conflict ? resolveConversationExecutionContext(payload.conversationId) : deferredSubmission
        ? await revalidateQueuedExecutionContext(deferredSubmission) : undefined;
      const provider = useProviderStore.getState();
      let snapshot: ChatSendSnapshot = deferredSubmission
        ? { ...deferredSubmission.intent, composerRevision: -1,
            executionContext: queuedExecutionContext!,
            modelSelectionCaptured: true,
            provider: { ...deferredSubmission.intent.provider,
              isLoading: provider.isLoading,
              providerConfigs: provider.providerConfigs.map(config => ({ ...config })) } }
        : captureSendSnapshot(payload.conversationId);
      if (pilotTarget) {
        const mode = pilotTarget.mode ?? 'Implement';
        snapshot.mode = mode;
        snapshot.agentType = mode === 'Implement' ? 'build' : null;
        snapshot.selectedTaskId = mode === 'Implement' ? (pilotTarget.taskId ?? '') : '';
        snapshot.executionContext = resolveConversationExecutionContext(payload.conversationId, mode);
        snapshot.composerRevision = -1;
        snapshot.modelSelectionCaptured = true;
        snapshot.provider.selectedProviderId = pilotConversation?.provider_id ?? null;
        snapshot.provider.selectedModelId = pilotConversation?.model_id ?? null;
        snapshot.provider.selectedReasoningEffort = pilotConversation?.reasoning_effort ?? null;
      }
      if (hasMultipleAgsdlContexts(payload.contextRefs ?? snapshot.composerContextRefs)) {
        throw buildSendError(i18n.t('agsdl.multipleChatSelections', { ns: 'agsdl', defaultValue: 'Keep only one AgSDL selection before sending.' }));
      }
      const capturedSourceRefs = deferredSubmission?.direction && payload.persistedUserMessage
        ? payload.persistedUserMessage.context_refs ?? payload.contextRefs ?? snapshot.composerContextRefs
        : payload.contextRefs ?? snapshot.composerContextRefs;
      const resolvedRefs = await resolveSelectedConversationSources(
        payload.conversationId, payload.content, capturedSourceRefs,
        Boolean(deferredSubmission?.direction),
      );
      if (payload.contextRefs !== undefined) payload = { ...payload, contextRefs: resolvedRefs };
      else snapshot = { ...snapshot, composerContextRefs: resolvedRefs };
      assertBlueprintAttachment(payload.conversationId, resolvedRefs);
      payload.hiddenContext = submissionHiddenContext(resolvedRefs, payload.hiddenContext);
      if (resolvedRefs?.some(ref => ref.agsdl?.contextKind === "runtime")) await assertRuntimeSelectionDestination(resolvedRefs, payload.conversationId, {
        conversation: () => get().conversations.find(item => item.id === payload.conversationId), plan: getArchitectPlan,
      });
      if (isAppShutdownGateActive()) throw buildSendError(i18n.t('shutdown.closing', 'Macro is closing.'));
      let queuedUserPersisted = false;
      return sendChatMessage({ ...payload,
        submissionTurnId: deferredSubmission?.direction?.target.turnId ?? deferredSubmission?.id ?? payload.submissionTurnId,
      }, snapshot, {
        owner: turnRuntime,
        messages: {
          persistence: chatPersistenceAdapters,
          assertUserWrite: assertBlueprintAttachment,
          saveImages: (messageId, images) => {
            if (pilotTarget && payload.persistedUserMessage?.id === messageId) {
              if (!cacheNativeImages(messageId, images)) throw buildSendError(i18n.t('chat.sendImagesSaveFailed', 'The message could not be saved with its images. Retry the draft.'));
              return;
            }
            const next = { ...get().messageImagesByMessageId, [messageId]: images };
            if (!persistMessageImageCache(next)) {
              throw buildSendError(i18n.t('chat.sendImagesSaveFailed', 'The message could not be saved with its images. Retry the draft.'));
            }
            set({ messageImagesByMessageId: next });
          },
          onUserPersisted: queuedSubmission ? async message => {
            await queueRuntime!.acknowledge(queuedSubmission, message);
            queuedUserPersisted = true;
          } : undefined,
          beforeAssistantStart: queuedSubmission ? assistant => queueRuntime!.beforeAssistantStart(queuedSubmission, assistant) : pilotTarget?.beforeAssistantStart,
          onAssistantStarted: queuedSubmission && !queuedSubmission.direction ? () => queueRuntime!.complete(queuedSubmission) : pilotTarget?.onAssistantStarted,
          canDeleteAfter: id => !turnRuntime.hasDirections(id),
          readUser: async (id, messageId) => (await loadConversationMessages(chatPersistenceAdapters, {
            conversationId: id, conversations: get().conversations,
          })).find(message => message.id === messageId),
          ensureLoaded: ensureMessagesLoadedForConversation,
          list: getOrderedConversationMessages,
          hasInterruptedApproval: (id) => get().pendingToolApprovalByConversationId[id]?.recoveryState === "interrupted",
          clearApprovalRecovery: (id) => persistToolApprovalRecovery(id, null),
        },
        admission: { begin: beginChatAdmission, closePreparation: closeChatPreparation, handoffQuestion: tauriIpc.chatAdmissionCompleteQuestionHandoff },
        preparation: {
          authorizePilotEffect: async (conversationId, taskId) => {
            assertPilotConversationActionAllowed(conversationId, pilotTarget?.actionToken);
            if (taskId) assertPilotTaskActionAllowed(taskId, pilotTarget?.actionToken);
            await pilotTarget?.beforeEffect?.();
            assertPilotConversationActionAllowed(conversationId, pilotTarget?.actionToken);
            if (taskId) assertPilotTaskActionAllowed(taskId, pilotTarget?.actionToken);
            if (pilotTarget && (deletedConversationIds.has(conversationId) ||
                useConversationArchiveStore.getState().archivedConversationIds.has(conversationId))) {
              throw buildSendError('This conversation can no longer accept messages.');
            }
          },
          assertCanSend: (id) => {
            if (queuedSubmission) queueRuntime!.assertCanDispatch(queuedSubmission);
            if ((deferredSubmission || pilotTarget) && useConversationArchiveStore.getState().archivedConversationIds.has(id)) {
              throw buildSendError(i18n.t('chat.queueUnavailable', 'This conversation can no longer accept queued messages.'));
            }
            assertImplementConversationContext(id);
            if (conflict && !isConflictAssistantContextAllowed(conflict, conflictAssistantSelection(id))) {
              throw buildSendError('Conflict context changed before sending.');
            }
            assertConversationRuntimeAvailableForSend(id);
          },
          isDeleted: (id) => deletedConversationIds.has(id) || Boolean(queuedSubmission?.direction && !queueRuntime?.hasEntry(queuedSubmission.id)) || Boolean((deferredSubmission || pilotTarget) &&
            useConversationArchiveStore.getState().archivedConversationIds.has(id)),
          createSessionId: createConversationSessionId,
          createTurnId: createConversationTurnId,
          onTurnCaptured: (id, lease) => {
            continuationIntents.set(id, { ...captureQueuedSubmission(lease.turnId, payload, snapshot),
              ownerSessionId: lease.sessionId, ownerTurnId: lease.turnId });
          },
          hasPendingArchitectConversation: (id) => pendingArchitectConversationDetailsById.has(id),
          materializeArchitectConversation: materializePendingArchitectConversationIfNeeded,
          isBlueprintCurrent: (id, conversationId) => useAppStore.getState().mode === "Architect" && selectedBlueprintForConversation(conversationId)?.id === id,
          bindArchitectConversation: bindPendingArchitectConversationIfNeeded,
          syncArchitectMetadata: syncArchitectMetadataFromDb,
          generateMetadata: maybeGenerateConversationMetadata,
        },
        configuration: {
          load: loadScopedTurnConfiguration,
          selectScoped: (config, captured, profile) => resolveScopedModelSelection(
            config, scopedModelPreferenceKeys(captured.mode, captured.agentType, profile),
          ),
          hasAuthSession: providerHasAuthSession,
          resolveApiKey: provider.resolveProviderApiKey,
          supportsNativeToolCalling: (providerId, modelId) =>
            typeof provider.supportsNativeToolCalling === "function"
              ? provider.supportsNativeToolCalling(providerId, modelId)
              : provider.selectedSupportsNativeToolCalling(),
        },
        tasks: {
          read: (id) => useTaskStore.getState().getTaskById(id),
          finalizeDraft: maybeFinalizeManualFeatureDraftForAssistantRequest,
          assertReady: id => assertImplementTaskReadyForSend(
            id, pilotTarget?.actionToken, pilotTarget?.beforeEffect,
          ),
          completeExecutionContext: (taskId, captured) => {
            const app = useAppStore.getState();
            const tasks = useTaskStore.getState();
            const merge = tasks.getMergeWorkflowRuntime?.(taskId);
            return completePreparedTaskExecutionContext(captured, {
              taskId,
              projects: [...(app.standaloneProjects ?? []), ...app.projectGroups.flatMap(group => group.projects)],
              projectGroups: app.projectGroups,
              tasks: tasks.tasks,
              branchWorktrees: tasks.branchWorktrees,
              // Loading a merge review does not activate its integration workspace.
              workspacePathOverridesByProjectId: Object.fromEntries(
                (merge?.repositories ?? [])
                  .filter(repository => captured.workspacePathsByProjectId[repository.projectId] === repository.repoPath)
                  .map(repository => [repository.projectId, repository.repoPath]),
              ),
            });
          },
          assertExecutionContextReady: assertStandaloneTaskExecutionContextReady,
          rollbackDraft: rollbackManualFeatureDraftAfterFailedLaunch,
          beginLaunch: beginStandaloneTaskLaunch,
          setLaunchStep: setStandaloneTaskLaunchStep,
          completeLaunch: completeStandaloneTaskLaunch,
          readLaunch: (id) => get().standaloneTaskLaunchByConversationId[id],
          failLaunch: failStandaloneTaskLaunch,
        },
        projection: {
          persistSelection: (mode, id) => {
            if (!deferredSubmission && !pilotTarget) persistSelectionForContext(mode, id);
          },
          publishUser: (message, context) => {
            if (queuedSubmission?.direction && !queueRuntime?.hasEntry(queuedSubmission.id)) return;
            if (!getOrderedConversationMessages(message.conversation_id).some(item => item.id === message.id)) get().addMessage(message);
            payload.onUserMessagePublished?.(message.id);
            for (const ref of (pilotTarget && payload.persistedUserMessage ? [] : context.contextRefs?.filter(isFileContextRef)) ?? []) {
              const path = getFileRefPath(ref);
              useCitationsStore.getState().addCitation({
                type: "file", scope: "context", source: path, title: ref.title, path,
                messageId: message.id, conversationId: message.conversation_id,
              });
            }
            if (context.clearComposerRevision !== undefined) {
              clearComposerContextRefsIfRevisionMatches(message.conversation_id, context.clearComposerRevision);
            }
          },
          publishAssistant: (message, capturedMode, capturedAgent) => {
            rememberAssistantTurnContext(message.id, message.conversation_id, capturedMode, capturedAgent);
            get().addMessage(message);
          },
          clearSecurity: clearConversationSecurityState,
          approvalRecoveryError: (message) => set({ toolApprovalRecoveryError: message }),
          launchError: (id, session, assistantId, error) => {
            const result = applyAssistantLaunchError(id, session, assistantId, error, { setSendState: true });
            if (queuedUserPersisted && !deletedConversationIds.has(id)) {
              notify.actionRequired(i18n.t("agsdl.queueReplyFailed", { ns: "agsdl", defaultValue: "The reply could not start" }), {
                description: i18n.t("agsdl.queueRecorded", { ns: "agsdl", defaultValue: "Your message and its context are saved in the conversation." }),
                notificationKey: `queued-message-failed:${id}`,
                tone: "warning",
                actions: [{
                  label: i18n.t("agsdl.openConversation", { ns: "agsdl", defaultValue: "Open conversation" }),
                  onClick: async () => { await get().selectConversation(id); },
                }],
              });
            }
            return result;
          },
          sendError: (message) => set({ sendState: "error", lastError: message }),
          timeline: (phase, context) => devLogger.info("Provider stream timeline", { phase, ...context }),
        },
        stream: {
          releasePrepared: (launch: Awaited<ReturnType<typeof prepareAssistantStreamLaunch>>) => launch.resources?.release(),
          prepare: async (request) => {
            const current = turnRuntime.read(request.conversationId);
            if (!(pilotTarget && payload.persistedUserMessage)) continuationIntents.set(request.conversationId, { ...captureQueuedSubmission(
              current.turnId ?? deferredSubmission?.id ?? createConversationTurnId(),
              { ...payload, conversationId: request.conversationId, contextRefs: payload.contextRefs ?? snapshot.composerContextRefs },
              { ...snapshot, mode: request.modeAtSend, agentType: request.agentTypeAtSend ?? null,
                executionContext: request.executionContext ?? snapshot.executionContext,
                provider: { ...snapshot.provider, selectedProviderId: request.providerId,
                  selectedModelId: request.modelId, selectedReasoningEffort: request.reasoningEffort ?? null } },
            ), ownerSessionId: current.sessionId ?? undefined, ownerTurnId: current.turnId ?? undefined });
            const captured = continuationIntents.get(request.conversationId)!;
            if (captured) await queueRuntime?.bindDirectionIntent(request.conversationId, captured.ownerSessionId!, captured.ownerTurnId!, captured.intent);
            return prepareAssistantStreamLaunch({ ...request, previewGrantId }, pilotTarget?.beforeEffect);
          },
          start: (request, launch) => startAssistantStream({
            ...launch,
            ...request,
            // Preparation completes workspaces for the task identity captured at send.
            internalAgentProfile: launch.internalAgentProfile,
            executionContext: request.executionContext ?? launch.executionContext,
            selectedProviderId: request.providerId,
            selectedModelId: request.modelId,
            selectedReasoningEffort: request.reasoningEffort,
            pilotActionToken: request.pilotActionToken,
          }),
        },
      });
    },

    queuedSubmissionRecoveryByConversationId: {},
    queuedSubmissionPreviews: [],
    pendingQueuedSubmissions: [],
    attemptedQueuedSubmissions: [],

    retryQueuedSubmissions: async (conversationId) => {
      const queue = await getQueueRuntime();
      notifiedQueuedSubmissionErrors.delete(conversationId);
      await queue.retry(conversationId);
    },
    editQueuedSubmission: async (id, content) => {
      const queue = await getQueueRuntime();
      await queue.edit(id, content);
    },
    removeQueuedSubmission: async (id) => {
      const queue = await getQueueRuntime();
      await queue.removeEntry(id);
    },

    stopConversationStream: (conversationId, pilotActionToken) => {
      assertPilotConversationActionAllowed(conversationId, pilotActionToken);
      stopConversationRuntimeLocally(conversationId);
    },

    clearConversationRuntimeError: (conversationId) => {
      const runtime = getConversationRuntimeSnapshot(
        get().conversationRuntimeById,
        conversationId,
      );
      if (runtime.phase !== "error") {
        return;
      }

      setConversationRuntime(conversationId, null);
    },

    retryAssistantPersistence: async (messageId) => {
      await getQueueRuntime();
      return retryAssistantPersistence(messageId, {
        persistence: chatPersistenceAdapters,
        messages: {
          read: id => findChatMessageInState(get(), id),
          patch: (id, fields) => get().updateMessageFields(id, fields),
          failed: markAssistantPersistenceFailure,
        },
        recovery: {
        save: async message => {
          await turnRuntime.drain(message.conversation_id);
          await recoverChatResponse(message, () => persistAssistantCompletionResult(chatPersistenceAdapters, {
            assistantMessageId: message.id, persistedAssistant: message,
            result: { visibleContent: message.content, hiddenContext: message.hidden_context,
              providerInputItems: message.provider_input_items, providerTurnState: message.provider_turn_state,
              toolTraces: message.tool_traces ?? [], completionReason: message.completion_reason,
              generationAttempts: message.generation_attempts },
          }), () => removeUnsavedAssistantResponseFromStorage(message.id));
        },

          clearError: clearAssistantPersistenceError,
          onSaved: message => queueRuntime?.confirmPersistedAssistant(message),
          resumeQueue: id => { void drainQueuedSubmissions(id); },
        },
      });
    },

    deleteUnsavedAssistantResponse: async (messageId) => {
      const assistantMessage = findChatMessageInState(get(), messageId);
      if (
        !assistantMessage ||
        assistantMessage.portable_history ||
        assistantMessage.role !== "assistant" ||
        assistantMessage.persistence_state !== "failed"
      ) {
        throw buildSendError("This assistant response cannot be deleted here.");
      }

      const orderedMessages = sortMessagesChronologically(
        get().getConversationMessages(assistantMessage.conversation_id),
      );
      const targetIndex = orderedMessages.findIndex(
        (message) => message.id === messageId,
      );
      const targetTurnId = getMessageTurnId(assistantMessage);
      const turnStartIndex = targetTurnId
        ? orderedMessages.findIndex(
            (message) => getMessageTurnId(message) === targetTurnId,
          )
        : -1;
      const hasLaterUnrelatedTurn = orderedMessages
        .slice(turnStartIndex)
        .some((message) => getMessageTurnId(message) !== targetTurnId);
      if (
        targetIndex < 0 ||
        !targetTurnId ||
        turnStartIndex < 0 ||
        turnStartIndex > targetIndex ||
        hasLaterUnrelatedTurn
      ) {
        throw buildSendError(
          "Only the latest unsaved assistant turn can be deleted.",
        );
      }
      const queue = await getQueueRuntime();
      const invalidatedDirectionIds = await queue.invalidateDirectionTurns(assistantMessage.conversation_id, [targetTurnId]);
      try {
        await deletePersistedConversationTurn(
          chatPersistenceAdapters,
          assistantMessage.conversation_id,
          targetTurnId,
        );
      } catch (error) {
        throw buildSendError(
          `Failed to delete the unsaved assistant response: ${toServiceError(error).message}`,
        );
      }

      await discardChatResponseCopy(assistantMessage, () => removeUnsavedAssistantResponseFromStorage(messageId));
      set((state) => {
        const currentConversationMessages = sortMessagesChronologically(
          getConversationMessagesFromState(
            state,
            assistantMessage.conversation_id,
          ),
        );
        const retainedConversationMessages = currentConversationMessages.filter(
          (message) => getMessageTurnId(message) !== targetTurnId,
        );
        const removedMessageIds = new Set(
          currentConversationMessages
            .filter((message) => getMessageTurnId(message) === targetTurnId)
            .map((message) => message.id),
        );
        const nextMessages = state.messages.filter(
          (message) => !removedMessageIds.has(message.id),
        );
        const rebuilt = buildMessageState(nextMessages);
        const nextMessageImages = Object.fromEntries(
          Object.entries(state.messageImagesByMessageId).filter(
            ([candidateMessageId]) => !removedMessageIds.has(candidateMessageId),
          ),
        );
        persistMessageImageCache(nextMessageImages);
        const nextQuestionnaireDrafts = clearQuestionnaireDraftsForConversations(
          state.questionnaireDraftsByConversationId,
          [assistantMessage.conversation_id],
        );
        saveQuestionnaireDraftsToStorage(nextQuestionnaireDrafts);
        const lastMessage = retainedConversationMessages.at(-1);
        return {
          messages: rebuilt.messages,
          messagesByConversationId: {
            ...state.messagesByConversationId,
            ...rebuilt.messagesByConversationId,
            [assistantMessage.conversation_id]: retainedConversationMessages,
          },
          messageIndexById: rebuilt.messageIndexById,
          messageImagesByMessageId: nextMessageImages,
          questionnaireDraftsByConversationId: nextQuestionnaireDrafts,
          skillTurnFeedbackByMessageId: Object.fromEntries(
            Object.entries(state.skillTurnFeedbackByMessageId).filter(
              ([candidateMessageId]) => !removedMessageIds.has(candidateMessageId),
            ),
          ),
          conversations: state.conversations.map((conversation) =>
            conversation.id === assistantMessage.conversation_id
              ? {
                  ...conversation,
                  message_count: retainedConversationMessages.length,
                  last_message: lastMessage?.content ?? "",
                  updated_at: new Date().toISOString(),
                }
              : conversation,
          ),
        };
      });
      clearAssistantPersistenceError(
        assistantMessage.conversation_id,
        messageId,
      );
      useCitationsStore.getState().pruneConversationCitations(
        assistantMessage.conversation_id,
        get()
          .getConversationMessages(assistantMessage.conversation_id)
          .map((message) => message.id),
      );
      try { await queue.finishDirectionDeletion(invalidatedDirectionIds); }
      catch (error) { console.warn('Direction cleanup remains pending after turn deletion.', error); }
      queueMicrotask(() => {
        void drainQueuedSubmissions(assistantMessage.conversation_id);
      });
    },

    stopStreaming: () => {
      const selectedConversationId = get().selectedConversationId;
      if (!selectedConversationId) {
        return;
      }
      assertPilotConversationActionAllowed(selectedConversationId);
      stopConversationRuntimeLocally(selectedConversationId);
    },

    getAgentCodeReplayPreview: async (messageId) => {
      const state = get();
      const target = state.messages.find((message) => message.id === messageId);
      if (!target || target.role !== "user") {
        return null;
      }
      const conversationMessages = getConversationMessagesFromState(
        state,
        target.conversation_id,
      );
      const checkpointHistory = await loadAgentCodeCheckpointHistory(
        target.conversation_id,
      );
      const checkpoints =
        get().agentCodeCheckpointsByConversationId[target.conversation_id] ??
        checkpointHistory.checkpoints;
      const preview = buildAgentCodeReplayPreview(
        target.conversation_id,
        messageId,
        conversationMessages,
        checkpoints,
        checkpointHistory,
      );
      return hydrateAgentCodeReplayPreviewCurrentState(preview);
    },

    restoreAgentCodeForReplay: async (preview) => {
      if (canUseRemoteKernel() && !tauriIpc.isTauriAvailable()) {
        throw new Error(
          "La restauration du code distant reste désactivée tant que le noyau headless ne peut pas garantir une reprise durable.",
        );
      }
      if (preview.affectedFiles.length === 0) {
        return;
      }
      const rollbackPreview = buildAgentCodeReplayRollbackPreview(preview);
      const recoveryKey = getAgentCodeReplayRecoveryKey(preview.conversationId);
      const recoveryMarker = {
        version: 1,
        conversationId: preview.conversationId,
        messageId: preview.messageId,
        rollbackPreview,
      };
      const pendingValueJson = JSON.stringify({
        ...recoveryMarker,
        phase: "pending",
      });
      const launchedValueJson = JSON.stringify({
        ...recoveryMarker,
        phase: "launched",
      });
      try {
        await tauriIpc.dbSetAppSetting({
          key: recoveryKey,
          valueJson: pendingValueJson,
        });
        await restoreAgentCodeReplayPreview(preview);
        pendingAgentCodeReplayMarkersByConversationId.set(
          preview.conversationId,
          { recoveryKey, launchedValueJson },
        );
        pendingAgentCodeReplayRollbacksByConversationId.set(
          preview.conversationId,
          async () => {
            await recoverAgentCodeReplayPreview(rollbackPreview);
            await tauriIpc.dbDeleteAppSetting(recoveryKey);
          },
        );
      } catch (error) {
        try {
          await recoverAgentCodeReplayPreview(rollbackPreview);
          await tauriIpc.dbDeleteAppSetting(recoveryKey);
        } catch (recoveryError) {
          replayRecoveryBlockedConversationIds.add(preview.conversationId);
          console.error("Agent code replay recovery remains pending:", recoveryError);
        }
        const normalized = toServiceError(error);
        set({ lastError: normalized.message, sendState: "error" });
        throw buildSendError(
          `Failed to restore code checkpoint before replay: ${normalized.message}`,
        );
      }
    },

    rollbackPendingAgentCodeReplay: async (conversationId) => {
      if (launchedAgentCodeReplayConversationIds.has(conversationId)) return;
      await forceRollbackPendingAgentCodeReplay(conversationId);
    },

    editMessage: async (messageId, newContent, options) => {
      const editContextRefs = options?.contextRefs ?? get().messages.find(message => message.id === messageId)?.context_refs;
      if (hasMultipleAgsdlContexts(editContextRefs)) {
        throw buildSendError(i18n.t('agsdl.multipleChatSelections', { ns: 'agsdl', defaultValue: 'Keep only one AgSDL selection before sending.' }));
      }
      const editedHiddenContext = options?.replaceStructuredFields ? options.hiddenContext : options?.hiddenContext ?? get().messages.find(message => message.id === messageId)?.hidden_context;
      const validatedHiddenContext = submissionHiddenContext(editContextRefs, editedHiddenContext);
      options = { ...options, hiddenContext: validatedHiddenContext };
      const editedDestination = get().messages.find(message => message.id === messageId)?.conversation_id;
      if (editedDestination) assertBlueprintAttachment(editedDestination, editContextRefs);
      if (editedDestination && editContextRefs?.some(ref => ref.agsdl?.contextKind === "runtime")) await assertRuntimeSelectionDestination(editContextRefs, editedDestination, {
        conversation: () => get().conversations.find(item => item.id === editedDestination), plan: getArchitectPlan,
      });
      const providerStateAtEdit = useProviderStore.getState();
      const {
        selectedProviderId,
        selectedModelId,
        selectedReasoningEffort,
        providerConfigs,
      } = providerStateAtEdit;
      const appStateAtEdit = useAppStore.getState();
      const modeAtEdit = appStateAtEdit.mode;
      const agentTypeAtEdit =
        modeAtEdit === "Implement" ? appStateAtEdit.agentType : null;
      if (!selectedProviderId || !selectedModelId) {
        const message = "Select a provider and model before sending a message.";
        set({ lastError: message, sendState: "error" });
        throw buildSendError(message);
      }

      const providerConfig = providerConfigs.find(
        (p) => p.id === selectedProviderId,
      );
      if (!providerConfig) {
        const message = "Provider configuration not found.";
        set({ lastError: message, sendState: "error" });
        throw buildSendError(message);
      }
      const state = get();
      const target = state.messages.find((message) => message.id === messageId);
      if (!target) {
        const message = "The message to edit is no longer available.";
        set({ lastError: message, sendState: "error" });
        throw buildSendError(message);
      }
      const editBlueprint = modeAtEdit === "Architect" && !demoWorkflowJourney
        ? selectedBlueprintForConversation(target.conversation_id) : undefined;
      if (editBlueprint === null) throw buildSendError("Open the editable blueprint before changing its conversation.");
      if (target.portable_history) {
        throw buildSendError("Imported history is read-only. Start a new message to continue.");
      }
      assertPilotConversationActionAllowed(target.conversation_id);
      if (!options?.skipAgentCodeReplayCheck) {
        const replayPreview = await get().getAgentCodeReplayPreview(messageId);
        if (replayPreview && replayPreview.affectedFiles.length > 0) {
          const message =
            "Replay blocked: confirm the code checkpoint restore before editing this earlier message.";
          set({ lastError: message, sendState: "error" });
          return;
        }
      }

      const conversationId = target.conversation_id;
      const assertEditedUserWrite = () => {
        if (editBlueprint && (useAppStore.getState().mode !== "Architect" || selectedBlueprintForConversation(conversationId) !== editBlueprint))
          throw buildSendError("A different blueprint is selected.");
        assertBlueprintAttachment(conversationId, editContextRefs);
      };
      assertEditedUserWrite();
      if (replayRecoveryBlockedConversationIds.has(conversationId)) {
        const message =
          "Replay recovery is pending for this conversation. Refresh the workspace to retry the recovery.";
        set({ lastError: message, sendState: "error" });
        throw buildSendError(message);
      }
      const turnId = getMessageTurnId(target);
      const sessionId = createConversationSessionId();
      const replayId = createConversationSessionId();
      const replayConversationMessages = getConversationMessagesFromState(
        state,
        conversationId,
      );
      const replayConversationMessageIds = new Set(
        replayConversationMessages.map((message) => message.id),
      );
      const replayLocalSnapshot = {
        conversation: state.conversations.find(
          (conversation) => conversation.id === conversationId,
        ) ?? null,
        messages: replayConversationMessages,
        messageImagesByMessageId: Object.fromEntries(
          Object.entries(state.messageImagesByMessageId).filter(([messageId]) =>
            replayConversationMessageIds.has(messageId),
          ),
        ),
        questionnaireDrafts: state.questionnaireDraftsByConversationId[
          conversationId
        ],
        agentCodeCheckpoints: state.agentCodeCheckpointsByConversationId[
          conversationId
        ],
        sessionCompactionEvents: state.sessionCompactionEventsByConversationId[
          conversationId
        ],
        citations: useCitationsStore
          .getState()
          .citations.filter((citation) => citation.conversationId === conversationId),
      };
      let providerAdmission: ProviderAdmission | undefined;
      let handedToStream = false;
      let replayPrepared = false;
      let replayRecoveryActive = false;
      const abortController = new AbortController();
      const executionContextAtEdit = resolveConversationExecutionContext(conversationId);
      let manualFeatureDraftRecovery: ManualFeatureDraftRecovery | null = null;
      let committedCodeReplay = !options?.skipAgentCodeReplayCheck;
      const taskAtEdit = target.task_id
        ? useTaskStore.getState().getTaskById(target.task_id)
        : undefined;
      const isRetryingManualFeatureLaunch =
        modeAtEdit === "Implement" &&
        taskAtEdit?.task_source === "standalone" &&
        taskAtEdit.standalone_kind === "manual_feature" &&
        taskAtEdit.draft === true;
      assertConversationRuntimeAvailableForSend(conversationId);
      turnRuntime.rememberSession(conversationId, sessionId);
      setConversationRuntime(
        conversationId,
        {
          phase: "preparing",
          sessionId,
          turnId,
          assistantMessageId: null,
          abortController,
          lastError: null,
        },
        { globalLastError: null },
      );
      if (isRetryingManualFeatureLaunch && target.task_id) {
        beginStandaloneTaskLaunch({
          conversationId,
          taskId: target.task_id,
          userMessageId: target.id,
          sessionId,
        });
      }
      const isCurrentPreparation = () => {
        const runtime = getConversationRuntimeSnapshot(
          get().conversationRuntimeById,
          conversationId,
        );
        return (
          !deletedConversationIds.has(conversationId) &&
          !abortController.signal.aborted &&
          runtime.phase === "preparing" &&
          runtime.sessionId === sessionId &&
          runtime.turnId === turnId &&
          runtime.abortController === abortController
        );
      };
      const restoreReplayRecovery = async (): Promise<void> => {
        if (!replayRecoveryActive) return;
        const runtime = getConversationRuntimeSnapshot(
          get().conversationRuntimeById,
          conversationId,
        );
        const ownsReplayFence =
          turnRuntime.latestSession(conversationId) === sessionId &&
          runtime.sessionId === sessionId &&
          runtime.turnId === turnId;
        if (!ownsReplayFence) return;
        try {
          const restored = await tauriIpc.dbRestoreConversationReplay({
            conversationId,
            replayId,
            sessionId,
            turnId,
          });
          if (!restored) {
            throw new Error("The replay recovery marker no longer matches this session.");
          }
          const latestRuntime = getConversationRuntimeSnapshot(
            get().conversationRuntimeById,
            conversationId,
          );
          if (
            turnRuntime.latestSession(conversationId) !== sessionId ||
            latestRuntime.sessionId !== sessionId ||
            latestRuntime.turnId !== turnId
          ) {
            throw new Error("A newer replay session won before recovery could update the local transcript.");
          }
          set((current) => {
            const currentConversationMessages = getConversationMessagesFromState(
              current,
              conversationId,
            );
            const currentConversationMessageIds = new Set(
              currentConversationMessages.map((message) => message.id),
            );
            const nextQuestionnaireDrafts = {
              ...current.questionnaireDraftsByConversationId,
            };
            if (replayLocalSnapshot.questionnaireDrafts) {
              nextQuestionnaireDrafts[conversationId] =
                replayLocalSnapshot.questionnaireDrafts;
            } else {
              delete nextQuestionnaireDrafts[conversationId];
            }
            const nextAgentCodeCheckpoints = {
              ...current.agentCodeCheckpointsByConversationId,
            };
            if (replayLocalSnapshot.agentCodeCheckpoints) {
              nextAgentCodeCheckpoints[conversationId] =
                replayLocalSnapshot.agentCodeCheckpoints;
            } else {
              delete nextAgentCodeCheckpoints[conversationId];
            }
            const nextCompactionEvents = {
              ...current.sessionCompactionEventsByConversationId,
            };
            if (replayLocalSnapshot.sessionCompactionEvents) {
              nextCompactionEvents[conversationId] =
                replayLocalSnapshot.sessionCompactionEvents;
            } else {
              delete nextCompactionEvents[conversationId];
            }
            const nextMessageImages = Object.fromEntries(
              Object.entries(current.messageImagesByMessageId).filter(
                ([messageId]) => !currentConversationMessageIds.has(messageId),
              ),
            );
            Object.assign(
              nextMessageImages,
              replayLocalSnapshot.messageImagesByMessageId,
            );
            return {
              ...buildMessageState([
                ...current.messages.filter(
                  (message) => message.conversation_id !== conversationId,
                ),
                ...replayLocalSnapshot.messages,
              ]),
              conversations: replayLocalSnapshot.conversation
                ? current.conversations.map((conversation) =>
                    conversation.id === conversationId
                      ? replayLocalSnapshot.conversation!
                      : conversation,
                  )
                : current.conversations,
              messageImagesByMessageId: nextMessageImages,
              questionnaireDraftsByConversationId: nextQuestionnaireDrafts,
              agentCodeCheckpointsByConversationId: nextAgentCodeCheckpoints,
              sessionCompactionEventsByConversationId: nextCompactionEvents,
            };
          });
          const currentCitations = useCitationsStore.getState().citations;
          useCitationsStore.setState({
            citations: [
              ...currentCitations.filter(
                (citation) => citation.conversationId !== conversationId,
              ),
              ...replayLocalSnapshot.citations,
            ],
          });
          conversationCompactionStateCache.delete(conversationId);
          replayRecoveryActive = false;
        } catch (recoveryError) {
          replayRecoveryBlockedConversationIds.add(conversationId);
          const normalized = toServiceError(recoveryError);
          set({
            lastError: `Replay recovery is pending and this conversation is locked: ${normalized.message}`,
            sendState: "error",
          });
        }
      };

      try {
        providerAdmission = await beginChatAdmission(conversationId, turnId, sessionId);
        if (!isCurrentPreparation()) return;
        const resolvedApiKey =
          providerConfig.isLocal || providerHasAuthSession(providerConfig)
            ? providerConfig.apiKey
            : await providerStateAtEdit.resolveProviderApiKey(selectedProviderId);
        if (!isCurrentPreparation()) {
          return;
        }
        const providerConfigForUse = {
          ...providerConfig,
          apiKey: resolvedApiKey,
          apiKeyLoaded:
            providerConfig.apiKeyLoaded || resolvedApiKey !== undefined,
        };

        if (modeAtEdit === "Implement" && target.task_id) {
          manualFeatureDraftRecovery =
            await maybeFinalizeManualFeatureDraftForAssistantRequest({
              conversationId,
              taskId: target.task_id,
              userContent: newContent,
              providerId: selectedProviderId,
              providerType: providerConfigForUse.providerType,
              baseUrl: providerConfigForUse.baseUrl,
              apiKey: providerConfigForUse.apiKey,
              modelId: selectedModelId,
              reasoningEffort: selectedReasoningEffort,
              onStep: (step) => {
                setStandaloneTaskLaunchStep(conversationId, sessionId, step);
              },
            });
          if (!isCurrentPreparation()) {
            return;
          }
          if (isRetryingManualFeatureLaunch) {
            setStandaloneTaskLaunchStep(
              conversationId,
              sessionId,
              "starting_agent",
            );
          }
          await assertImplementTaskReadyForSend(target.task_id);
          if (!isCurrentPreparation()) {
            return;
          }
        }

        const nextHiddenContext = options?.replaceStructuredFields
          ? options.hiddenContext
          : target.hidden_context;
        const nextProviderInputItems = options?.replaceStructuredFields
          ? cloneProviderInputItems(options.providerInputItems)
          : target.provider_input_items;
        if (!tauriIpc.isTauriAvailable()) {
          assertEditedUserWrite();
          await persistEditedUserMessage({
            messageId,
            turnId,
            content: newContent,
            hiddenContext: options?.hiddenContext,
            contextRefs: options?.contextRefs,
            providerInputItems: options?.providerInputItems,
            replaceStructuredFields: options?.replaceStructuredFields,
          });
        }
        if (!isCurrentPreparation()) return;
        const updatedTargetMessage: ChatMessage = tauriIpc.isTauriAvailable()
          ? {
              ...target,
              content: newContent,
              turn_id: turnId,
              hidden_context: nextHiddenContext,
              context_refs: options?.contextRefs ?? target.context_refs,
              provider_input_items: nextProviderInputItems,
            }
          : get().messages.find((message) => message.id === messageId) ?? target;

        try {
          await trimConversationAfterMessage({
            conversationId,
            messageId,
            clearQuestionnaireSession: options?.clearQuestionnaireSession,
            updatedMessage: updatedTargetMessage,
            assertUserWrite: assertEditedUserWrite,
            replayRecovery: tauriIpc.isTauriAvailable()
              ? {
                  sessionId,
                  turnId,
                  replayId,
                  content: newContent,
                  hiddenContext: nextHiddenContext,
                  contextRefs: options?.contextRefs ?? target.context_refs,
                  providerInputItems: nextProviderInputItems,
                }
              : undefined,
          });
          replayPrepared = tauriIpc.isTauriAvailable();
          replayRecoveryActive = replayPrepared;
        } catch (trimError) {
          if (!tauriIpc.isTauriAvailable()) {
            await persistEditedUserMessage({
              messageId,
              turnId: getMessageTurnId(target),
              content: target.content,
              hiddenContext: target.hidden_context,
              contextRefs: target.context_refs,
              providerInputItems: target.provider_input_items,
              replaceStructuredFields: true,
            });
          }
          throw trimError;
        }
        if (!isCurrentPreparation()) {
          return;
        }

        if (replayPrepared) {
          await tauriIpc.dbCompleteConversationReplay({ conversationId, replayId });
        }
        if (!isCurrentPreparation()) {
          return;
        }

        const replayLaunched = await restartAssistantFromEditedMessage({
          providerAdmission,
          sessionId,
          turnId,
          messageId,
          conversationId,
          taskId: target.task_id ?? "",
          userContent: newContent,
          modeAtSend: modeAtEdit,
          architectPlanAtSend: demoWorkflowJourney && appStateAtEdit.activeArchitectPlanId ? {
            planId: appStateAtEdit.activeArchitectPlanId,
            targetBranch: resolveTargetBranch(appStateAtEdit.activePlanContext?.targetBranch),
          } : undefined,
          providerId: selectedProviderId,
          modelId: selectedModelId,
          reasoningEffort: selectedReasoningEffort,
          providerConfig: providerConfigForUse,
          executionContext: executionContextAtEdit,
          providerSupportsNativeToolCalling:
            providerStateAtEdit.selectedSupportsNativeToolCalling(),
          abortController,
          manualFeatureDraftRecovery,
          agentTypeAtSend: agentTypeAtEdit,
          replayRecovery: replayPrepared
            ? {
                replayId,
                onLaunched: async () => {
                  await markPendingAgentCodeReplayLaunched(conversationId);
                  replayPrepared = false;
                },
                onProgress: async () => {
                  await commitPendingAgentCodeReplay(conversationId);
                  replayRecoveryActive = false;
                },
                onFailedBeforeProgress: async () => {
                  await restoreReplayRecovery();
                  if (!replayRecoveryActive) {
                    await forceRollbackPendingAgentCodeReplay(conversationId);
                  }
                },
              }
            : undefined,
        });
        handedToStream = replayLaunched;
        committedCodeReplay = replayLaunched;
        if (replayLaunched && isRetryingManualFeatureLaunch) {
          completeStandaloneTaskLaunch(conversationId, sessionId);
        }
      } catch (error) {
        await restoreReplayRecovery();
        if (manualFeatureDraftRecovery) {
          await rollbackManualFeatureDraftAfterFailedLaunch(
            manualFeatureDraftRecovery,
          );
        }
        if (isRetryingManualFeatureLaunch) {
          const normalized = toServiceError(error);
          const retryTask = target.task_id
            ? useTaskStore.getState().getTaskById(target.task_id)
            : undefined;
          failStandaloneTaskLaunch({
            conversationId,
            sessionId,
            error: normalized.message,
            canRetry: retryTask?.draft === true,
          });
        }
        if (isCurrentPreparation()) {
          applyAssistantLaunchError(conversationId, sessionId, null, error, {
            setSendState: true,
          });
        }
      } finally {
        if (!committedCodeReplay && replayRecoveryActive) {
          await restoreReplayRecovery();
        }
        if (providerAdmission && !committedCodeReplay && !replayRecoveryActive) {
          try {
            await forceRollbackPendingAgentCodeReplay(conversationId);
          } catch (rollbackError) {
            replayRecoveryBlockedConversationIds.add(conversationId);
            console.error("Failed to roll back replayed code:", rollbackError);
          }
        }
        if (!handedToStream && providerAdmission?.kind === 'globalChat') {
          try { await closeChatPreparation(providerAdmission.context, conversationId); }
          catch (error) { set({ lastError: toServiceError(error).message }); }
        }
      }
    },

    startSubscriptions,
    stopSubscriptions,
    drainSubscriptions: async () => {
      await subscriptionRetirement;
      await selectionPersistence.drain();
      if (subscriptionCleanupFailures.length) {
        throw new AggregateError(subscriptionCleanupFailures.splice(0), "Failed to stop Chat subscriptions.");
      }
    },

    reconcileConversationAdmission,
    withArchiveReadersPaused: async operation => {
      const scope = subscriptionScope;
      try {
        return await withArchiveReadersPaused(() => resetNativeImageHydration(true), operation);
      } finally {
        if (scope?.isActive() && subscriptionScope === scope) {
          const { messages, selectedConversationId } = get();
          const visibleArchive = messages.filter(message =>
            message.conversation_id === selectedConversationId && message.portable_history,
          );
          if (visibleArchive.length) void hydrateNativeMessageImages(visibleArchive, scope).catch(() => undefined);
        }
      }
    },
    initializeCritical: async (lifecycle) => {
      lifecycle?.assertActive();
      await activateArchiveReaders();
      lifecycle?.assertActive();
      // Retire waiters, then drain in-flight writes before reading recovery data.
      const retiredConversationIds = Object.keys(get().conversationRuntimeById);
      const retiredApprovalQueues = [...pendingToolApprovalQueues.values()];
      toolApprovalRuntimeEpoch += 1;
      for (const resolve of pendingToolApprovalResolvers.values()) resolve({ kind: "expired" });
      pendingToolApprovalResolvers.clear();
      pendingToolApprovalSettlements.clear();
      pendingToolApprovalBeforeEffects.clear();
      pendingToolApprovalQueues.clear();
      Object.values(get().conversationRuntimeById).forEach((runtime) => {
        runtime?.abortController?.abort();
      });
      architectTurns.clear();
      architectConversationRecoveryContexts.clear();
      turnRuntime.reset();
      continuationIntents.clear();
      deletedConversationIds.clear();
      pendingConversationDeletionIds.forEach((conversationId) => {
        deletedConversationIds.add(conversationId);
      });
      messageLoadPromisesByConversationId.clear();
      resetNativeImageHydration();
      agentCodeCheckpointLoadPromisesByConversationId.clear();
      contextDiagnosticsRequestIds.clear();
      cancelAllLiveContextDiagnosticsRefreshSchedules();
      pendingArchitectConversationIdsByPlanKey.clear();
      pendingArchitectConversationDetailsById.clear();
      pendingAgentCodeReplayRollbacksByConversationId.clear();
      pendingAgentCodeReplayMarkersByConversationId.clear();
      launchedAgentCodeReplayConversationIds.clear();
      cancelStream();
      set({
        composerDraftConversationAliases: {},
        conversationRuntimeById: {},
        standaloneTaskLaunchByConversationId: {},
        conversationCompactionStatusById: {},
        sessionCompactionEventsByConversationId: {},
        agentCodeCheckpointsByConversationId: {},
        contextDiagnosticsByConversationId: {},
        liveStreamContextEstimatesByConversationId: {},
        skillTurnFeedbackByMessageId: {},
        isLoading: true,
        isStreaming: false,
        sendState: "idle",
        lastError: null,
        abortController: null,
        hydrationStatus: "hydrating",
        restoreStatus: "idle",
        activeContextKey: null,
        selectedConversationContextKey: null,
        selectionRequestId: 0,
        pendingArchitectPlanSwitchRequestId: null,
        messageLoadStatusByConversationId: {},
      });
      try {
        await Promise.allSettled([
          ...retiredApprovalQueues,
          ...retiredConversationIds.map((id) => turnRuntime.drain(id)),
        ]);
        lifecycle?.assertActive();
        await get().drainSubscriptions();
        lifecycle?.assertActive();
        const storedSelections = await loadPreference<PersistedAIContextSelections>(
          PREF_KEYS.AI_CONTEXT_SELECTIONS,
        );
        lifecycle?.assertActive();
        aiSelections = normalizeAIContextSelections(storedSelections);
        aiSelectionsLoaded = true;
        if (!subscriptionScope) startSubscriptions(lifecycle);

        hydrationPromise = hydrateChatSnapshot(lifecycle);
        await hydrationPromise;
        lifecycle?.assertActive();
        hydrationPromise = null;
      } catch (error) {
        lifecycle?.assertActive();
        hydrationPromise = null;
        const normalized = toServiceError(error);
        console.error("Failed to initialize chat store:", normalized.message);
        const messageImagesByMessageId = loadMessageImagesFromStorage();
        await drainComposerDraftWrites().catch(() => undefined);
        const composerDraftsByContextKey = restorePersistedComposerDrafts(
          [],
          EMPTY_STRING_SET,
          false,
        );
        set({
          conversations: [],
          ...buildMessageState([]),
          messageLoadStatusByConversationId: {},
          messageImagesByMessageId,
          composerDraftsByContextKey,
          selectedConversationId: null,
          selectedConversationIdsByMode: {},
          hydrationStatus: "error",
          restoreStatus: "error",
          activeContextKey: null,
          selectedConversationContextKey: null,
          selectionRequestId: 0,
          pendingArchitectPlanSwitchRequestId: null,
          conversationRuntimeById: {},
          standaloneTaskLaunchByConversationId: {},
          conversationCompactionStatusById: {},
          sessionCompactionEventsByConversationId: {},
          agentCodeCheckpointsByConversationId: {},
          contextDiagnosticsByConversationId: {},
          liveStreamContextEstimatesByConversationId: {},
          isLoading: false,
          isStreaming: false,
          sendState: "error",
          lastError: normalized.message,
          abortController: null,
        });

        aiSelectionsLoaded = true;
        if (!subscriptionScope) startSubscriptions(lifecycle);
      }
    },

    resumeAfterInitialize: async (lifecycle) => {
      lifecycle?.assertActive();
      try {
        await get().ensureConversationForCurrentMode(lifecycle);
        lifecycle?.assertActive();
      } catch (error) {
        lifecycle?.assertActive();
        const normalized = toServiceError(error);
        console.error("Failed to resume chat context:", normalized.message);
        set({
          restoreStatus: "error",
          lastError: normalized.message,
        });
      }
    },

    initialize: async (lifecycle) => {
      lifecycle?.assertActive();
      await get().initializeCritical(lifecycle);
      lifecycle?.assertActive();
      await get().resumeAfterInitialize(lifecycle);
      lifecycle?.assertActive();
    },
  };
});

// Store replacement is the last owner of diagnostic copies, including all
// clear/restore/profile paths. In-flight diagnostics and streams retain theirs.
useChatStore.subscribe((state, previous) => {
  if (state.liveStreamContextEstimatesByConversationId === previous.liveStreamContextEstimatesByConversationId) return;
  for (const [id, estimate] of Object.entries(previous.liveStreamContextEstimatesByConversationId)) {
    if (estimate?.baseline?.resources !== state.liveStreamContextEstimatesByConversationId[id]?.baseline?.resources) {
      estimate?.baseline?.resources?.release();
    }
  }
});
