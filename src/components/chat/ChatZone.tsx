import { demoWorkflowJourney } from "../../services/operateWorkspace";
import { bindBrowserComposer } from "../../services/operateBrowserShare";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { captureAgsdlChatContext, getAgsdlContext, replaceAgsdlChatContext, legacyAgsdlReference, serializeAgsdlChatContext, readAgsdlChatSelection, isAgsdlChatContextCurrent } from "../../stores/agsdl/chatContext";
import { createComposerTransaction } from "../../services/chat/composerTransaction";
import { COMPOSER_REFERENCE_PATTERN, resolveReference, referenceText } from "../../services/chat/composerReferenceText";
import { captureComposerSnapshot, hasMultipleAgsdlContexts, rebindAgsdlContextRefs, sameComposerSnapshot, persistableContextRefs } from "../../services/chat/composerSubmission";
import type { ContextRefKind } from "../../types";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { AgsdlSentSelection } from "../agsdl/AgsdlChatSelection";
import { macroPilotNativeClient } from '../../services/macroPilot/nativeClient';
import { macroConnectReaderPorts } from '../../composition/macroConnectReader';
import { macroPilotRuntime } from '../../composition/macroPilotDesktop';
import { usePilotStore } from '../../stores/usePilotStore';
import type { ConsumerReaderPorts } from '../../services/macroPilot/consumerReader';
import { ArrowRightLeft } from 'lucide-react';
import { observeConversationMessage } from '../../services/conversationReadObservation';
import { HistoricalMessageContent } from './HistoricalMessageContent';
import { retainArchiveImages } from '../../services/archiveImages';
import { onArchiveReadersRetiring } from '../../services/conversationPortableArchive';
import { acknowledgeDisplayedConversation } from '../../services/conversationManagementService';
import { getPlanFinalizationTaskDisplayTitle } from '../../services/planFinalization';
import { useShortcutBinding } from '../../hooks/useShortcutBinding';
import React, {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../stores/useAppStore';
import { useChatStore } from '../../stores/useChatStore';
import { useConversationGoalStore } from '../../stores/useConversationGoalStore';
import { useConversationArchiveStore } from '../../stores/useConversationArchiveStore';
import { useCitationsStore } from '../../stores/useCitationsStore';
import { ActionableErrorCallout } from '../shared/ActionableErrorCallout';
import { presentServiceError, resolveDegradedErrorPresentation } from '../../services/degradedErrorPresentation';
import type {
  ComposerDraft,
  ManualCompactionResult,
  ManualCompactionSkipReason,
  MessageImageAttachment,
} from '../../stores/useChatStore';
import { useSkillsStore } from '../../stores/useSkillsStore';
import type {
  ChatMessage,
  ContextReference,
  PersistedContextReference,
  PlanNode,
  PredictedBranch,
  SkillManifest,
  SkillTurnFeedback,
  StandaloneTaskLaunchProgress,
  WorkspaceFileReference,
} from '../../types';
import { useProviderStore } from '../../stores/useProviderStore';
import { useSpeechToTextStore } from '../../stores/useSpeechToTextStore';
import { useShortcutsStore } from '../../stores/useShortcutsStore';
import { formatBindingForDisplay } from '../../shortcuts/utils';
import { useTaskStore } from '../../stores/useTaskStore';
import type { CatalogedImplementTask } from '../../services/implementTaskCatalog';
import { Icon, type IconName } from '../ui/Icon';
import { SpinnerIcon } from '../ui/SpinnerIcon';
import { cn } from '../../utils/cn';
import { ModelDropdown } from '../ai/ModelDropdown';
import { ReasoningDropdown } from '../ai/ReasoningDropdown';
import { MarkdownRenderer } from './MarkdownRenderer';
import { PrivateAccessCard } from '../ui/PrivateAccessCard';
import { chatPrivateCallCard, replyToChatPrivateCall, type ChatPrivateCallRequest } from '../../services/chatPrivateCall';
import { messageDisplayDate } from '../../services/chatHistoryDisplay';
import { useScrollMagnet } from '../../hooks/useScrollMagnet';
import { useSpeechDictation } from '../../hooks/useSpeechDictation';
import { ScrollSeparator } from './ScrollSeparator';
import { SpeechDictationButton } from './SpeechDictationButton';
import { SpeechRecordingBar } from './SpeechRecordingBar';
import {
  locateSpeechComposerInsertion,
  replaceSpeechComposerInsertion,
  type SpeechComposerInsertion,
} from './speechComposerText';
import { ContextReferenceChip } from './ContextReferenceChip';
import {
  getFocusedProjectForGroup,
  getGlobalProjectById,
  getRepositoryScopedProjectIds,
} from '../../services/globalProjects';
import {
  isProjectWorkspaceMissing,
  resolveProjectWorkspaceState,
} from '../../services/projectWorkspaceState';
import { ARCHITECT_GENERATE_STRATEGY_BUTTON_PROMPT_SUFFIX } from '../../services/architectChat';
import { getArchitectPlanPrimaryName } from '../../services/architectPlanPresentation';
import { resolveActiveConversationQuestionnaire } from '../../services/chatQuestionnaires';
import { buildImplementKickoffPrompt } from '../../services/implementKickoff';
import { getServiceRuntimeCapabilities } from '../../services';
import {
  clearConflictAssistantInternalAgentProfile,
  getConflictAssistantInternalAgentProfile,
} from '../../services/conflictAssistantService';
import { getConflictAssistantContext, isConflictAssistantContextAllowed } from '../../services/conflictAssistantContext';
import { useVirtualMessages } from '../../hooks/useVirtualList';
import { usePerformanceMonitor } from '../../hooks/usePerformanceMonitor';
import LazyComposerEditor, { type ComposerEditorHandle } from './composer/LazyComposerEditor';
import { consumeComposerImagePaste } from './composer/composerPaste';
import {
  ARCHITECT_PLAN_SELECTOR_STATE_EVENT,
  dispatchArchitectPlanSelectorRequest,
  requestArchitectPlanSelectorState,
  type ArchitectPlanSelectorStateDetail,
} from '../architect/planSelectorEvents';
import { ProjectWorkspaceEmptyState } from '../shared/ProjectWorkspaceEmptyState';
import { PanelEmptyState } from '../shared/PanelEmptyState';
import { getPlanNodeTodoState } from '../../services/planNodeTodos';
import {
  getDependencyBlockedMessage,
  TaskBlockedState,
} from '../implement/TaskBlockedState';
import {
  buildChatTranscriptItems,
  buildTranscriptMessageIndex,
  buildTranscriptBootstrapWindow,
  isChatTranscriptCompactionProgressPhase,
  type ChatTranscriptItem,
  type ChatTranscriptMessageItem,
} from './transcriptItems';
import {
  CompactionBoundaryRow,
  CompactionProgressRow,
} from './CompactionTranscriptUi';
import { useAgentCodeReplayConfirmation } from './useAgentCodeReplayConfirmation';
import { notify } from '../ui/toastService';
import { toServiceError, type ServiceError } from '../../services/contracts/errors';
import { parseConversationGoalCommand } from '../../services/conversationGoalCommand';
import { conversationGoalProductFlow } from '../../composition/goalProductComposition';
import { isTauriAvailable } from '../../services/ipc/runtime';
import { chatAdmissionMode, type ChatAdmissionMode } from '../../services/ipc/chatAdmission';
import { StandaloneTaskLaunchProgressCard } from './StandaloneTaskLaunchProgressCard';
import { isManualDraftPendingInitialization } from '../../services/manualDraftInitialization';
import { ChatComposerNotice, ChatComposerNoticeStack } from './ChatComposerNotices';
import { UnresolvedToolInvocationsNotice } from './UnresolvedToolInvocationsNotice';
import {
  CONVERSATION_ATTACHMENT_ACCEPT,
  CONVERSATION_ATTACHMENT_EXTENSIONS,
  ConversationAttachmentError,
  MAX_CONVERSATION_ATTACHMENT_FILE_BYTES,
  MAX_CONVERSATION_ATTACHMENT_FILES,
  MAX_CONVERSATION_ATTACHMENT_TOTAL_BYTES,
  prepareConversationAttachments,
  persistConversationAttachments,
  AttachmentPersistenceError,
  IMAGE_ATTACHMENT_ACCEPT,
  imageDataUrlByteLength,
  validateImageAttachments,
  acquireAttachmentImport,
} from '../../services/conversationFileAttachments';

const QueuedMessagesPanel = React.lazy(() =>
  import('./QueuedMessagesPanel').then((module) => ({ default: module.QueuedMessagesPanel })),
);

const ConversationGoalBanner = React.lazy(() =>
  import('./ConversationGoalBanner').then((module) => ({
    default: module.ConversationGoalBanner,
  })),
);
const QuestionnaireFooter = React.lazy(() =>
  import('./QuestionnaireFooter').then((module) => ({ default: module.QuestionnaireFooter })),
);
const ToolApprovalFooter = React.lazy(() =>
  import('./ToolApprovalFooter').then((module) => ({ default: module.ToolApprovalFooter })),
);
const QuestionnaireResponseSummary = React.lazy(() =>
  import('./QuestionnaireResponseSummary').then((module) => ({
    default: module.QuestionnaireResponseSummary,
  })),
);
const TaskExecutionGraphDialog = React.lazy(() => import('../tasks/TaskExecutionGraphDialog'));

const ImplementTaskTodoDropdown = React.lazy(() =>
  import('./ImplementTaskTodoDropdown').then((module) => ({
    default: module.ImplementTaskTodoDropdown,
  })),
);
const ContextWindowIndicator = React.lazy(() =>
  import('./ContextWindowIndicator').then((module) => ({
    default: module.ContextWindowIndicator,
  })),
);
const AgentCodeReplayConfirmModal = React.lazy(() =>
  import('./AgentCodeReplayConfirmModal').then((module) => ({
    default: module.AgentCodeReplayConfirmModal,
  })),
);
const ImagePreviewModal = React.lazy(() =>
  import('../modals/ImagePreviewModal').then((module) => ({
    default: module.ImagePreviewModal,
  })),
);
const ArchiveReaderDialog = React.lazy(() =>
  import('./ArchiveReaderDialog').then((module) => ({ default: module.ArchiveReaderDialog })),
);
const SystemConversationCards = React.lazy(() =>
  import('./SystemConversationCards').then(module => ({ default: module.SystemConversationCards })),
);
const GoalAuditArtifactsButton = React.lazy(() =>
  import('./GoalAuditArtifactsButton').then((module) => ({ default: module.GoalAuditArtifactsButton })),
);
const TransferConversationDialog = React.lazy(() =>
  import('../connect/TransferConversationDialog').then((module) => ({ default: module.TransferConversationDialog })),
);
const PlanFormModal = React.lazy(() =>
  import('../architect/PlanFormModal').then((module) => ({
    default: module.PlanFormModal,
  })),
);

interface ChatZoneProps {
  headerActions?: React.ReactNode;
}

interface ContextControlsVisibilityInput {
  mode: 'Chat' | 'Architect' | 'Implement';
  selectedConversationId?: string | null;
  selectedTaskId?: string | null;
  activeArchitectPlanId?: string | null;
}

export const shouldShowContextControls = ({
  mode,
  selectedConversationId,
  selectedTaskId,
  activeArchitectPlanId,
}: ContextControlsVisibilityInput): boolean => {
  if (!selectedConversationId) {
    return false;
  }

  if (mode === 'Implement') {
    return Boolean(selectedTaskId);
  }

  if (mode === 'Architect') {
    return Boolean(activeArchitectPlanId);
  }

  return true;
};

type ManualCompactionPhase = 'idle' | 'analyzing';
type ArchitectStrategyProgressAction = 'generate-strategy' | 'regenerate-strategy';
interface ArchitectToolbarButton {
  icon: IconName;
  label: string;
  title: string;
}
interface ArchitectButtonAction extends ArchitectToolbarButton {
  id: ArchitectStrategyProgressAction;
  fullPrompt: string;
  displayDescription: string;
}
const MANUAL_COMPACTION_RETAINED_USER_TURNS = 2;

const formatComposerAttachmentSize = (sizeBytes?: number): string => {
  if (typeof sizeBytes !== 'number' || sizeBytes < 1024) {
    return `${sizeBytes ?? 0} B`;
  }
  const sizeKb = sizeBytes / 1024;
  return sizeKb < 1024 ? `${sizeKb.toFixed(sizeKb >= 10 ? 0 : 1)} KB` : `${(sizeKb / 1024).toFixed(1)} MB`;
};

type ChatTranslation = ReturnType<typeof useTranslation>['t'];

const normalizeArchitectActionPrompt = (value: string): string =>
  value.trim().replace(/\s+/g, ' ');

const buildArchitectButtonActions = (t: ChatTranslation): Record<
  ArchitectStrategyProgressAction,
  ArchitectButtonAction
> => ({
  'generate-strategy': {
    id: 'generate-strategy',
    icon: 'sparkles',
    label: t('architect.generateStrategy', 'Generate Strategy'),
    title: t('architect.generateStrategyHint'),
    displayDescription: t('architect.generateStrategyHint'),
    fullPrompt: `User explicitly requested to generate the strategy now. Use the plan conversation, the user's expressed intent, the plan scope, selected projects, inspected code context, and answers gathered with the \`question\` tool when clarification is necessary. Call \`strategy_generate\` with a complete initial strategy (full nodes and dependencies). ${ARCHITECT_GENERATE_STRATEGY_BUTTON_PROMPT_SUFFIX}`,
  },
  'regenerate-strategy': {
    id: 'regenerate-strategy',
    icon: 'refresh-cw',
    label: t('architect.regenerateStrategy', 'Regenerate Strategy'),
    title: t('architect.regenerateStrategyHint'),
    displayDescription: t('architect.regenerateStrategyHint'),
    fullPrompt: `User explicitly requested to regenerate the strategy. Reassess the full plan conversation, the user's expressed intent, the plan scope, selected projects, inspected code context, and answers gathered with the \`question\` tool when clarification is necessary. Call \`strategy_generate\` with a complete replacement strategy (full nodes and dependencies). ${ARCHITECT_GENERATE_STRATEGY_BUTTON_PROMPT_SUFFIX}`,
  },
});

const resolveArchitectButtonActionFromContent = (
  content: string,
  t: ChatTranslation,
): ArchitectButtonAction | null => {
  const actions = buildArchitectButtonActions(t);
  const normalizedContent = normalizeArchitectActionPrompt(content);
  const exactMatch = Object.values(actions).find(
    (action) => normalizeArchitectActionPrompt(action.fullPrompt) === normalizedContent,
  );
  if (exactMatch) return exactMatch;

  return null;
};

const formatManualCompactionTokens = (value: number): string => {
  const rounded = Math.max(0, Math.round(value));
  if (rounded >= 1000) return `${Math.round(rounded / 1000).toLocaleString()}k`;
  return rounded.toLocaleString();
};

const getManualCompactionSkipDescription = (
  reason: ManualCompactionSkipReason,
  result: Extract<ManualCompactionResult, { outcome: 'skipped' }>,
  t: ReturnType<typeof useTranslation>['t'],
): string => {
  switch (reason) {
    case 'not_enough_history':
      return t(
        'chat.manualCompaction.skipNotEnoughHistory',
        "Macro keeps the last {{count}} user turns; this conversation does not have enough older history to replace yet.",
        { count: result.retainedTurnCount },
      );
    case 'already_current':
      return t(
        'chat.manualCompaction.skipAlreadyCurrent',
        'The existing checkpoint already covers the useful older turns for this context.',
      );
    case 'not_beneficial':
      return t(
        'chat.manualCompaction.skipNotBeneficial',
        'The estimated summary would not have reduced the payload sent to the provider.',
      );
    case 'below_threshold':
    default:
      return t(
        'chat.manualCompaction.skipBelowThreshold',
        'Context is still light; creating a summary now would mostly add noise.',
      );
  }
};

const ComposerFallbackStatus: React.FC = () => (
  <div className="sr-only" aria-live="polite">
    Loading composer
  </div>
);

const EMPTY_RENDER_MESSAGES: ChatMessage[] = [];
const CHAT_TRANSCRIPT_ITEM_GAP = 24;
const CHAT_ARCHITECT_ACTION_ITEM_GAP_REDUCTION = 16;
const CHAT_COMPACTION_ROW_ESTIMATED_SIZE = 40;
const CHAT_COMPACTION_AFTER_ASSISTANT_GAP_REDUCTION = CHAT_TRANSCRIPT_ITEM_GAP;
const EMPTY_SESSION_COMPACTION_EVENTS: {
  id: string;
  status: 'running' | 'completed';
  displayAfterMessageId?: string | null;
  logicalUpToMessageId?: string | null;
  kind?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}[] = [];

const getAssistantCompletionNotice = (
  completionReason: ChatMessage['completion_reason'] | undefined,
  t: ReturnType<typeof useTranslation>['t']
): { title: string; description: string } | null => {
  switch (completionReason) {
    case 'tool_loop':
      return {
        title: t('chat.toolLoopNoticeTitle'),
        description: t('chat.toolLoopNoticeDescription'),
      };
    case 'tool_turn_limit':
      return {
        title: t('chat.toolTurnLimitNoticeTitle', 'Tool turn limit reached'),
        description: t(
          'chat.toolTurnLimitNoticeDescription',
          'Macro stopped the agent loop after the configured turn limit. Change or disable it in Settings > General > Max agent turns, then send a new message to continue.'
        ),
      };
    case 'post_tool_empty_fallback':
      return {
        title: t('chat.toolTurnLimitFallbackTitle', 'Tool turn limit reached'),
        description: t(
          'chat.toolTurnLimitFallbackDescription',
          'The final no-tool pass did not produce a usable answer, so Macro showed a fallback summary.'
        ),
      };
    case undefined:
    case 'completed':
    case 'length_recovered':
    case 'incomplete_recovered':
      return null;
    default:
      return {
        title: t('chat.providerCompletionNoticeTitle', 'Response interrupted'),
        description: t('chat.providerCompletionNoticeDescription',
          'The provider ended this response with reason: {{reason}}. You can revise your request and try again.',
          { reason: completionReason }),
      };
  }
};

const AssistantCompletionNotice: React.FC<{
  completionReason: ChatMessage['completion_reason'] | undefined;
  hasPreviousContent: boolean;
}> = ({ completionReason, hasPreviousContent }) => {
  const { t } = useTranslation();
  const notice = getAssistantCompletionNotice(completionReason, t);

  if (!notice) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-chat-completion-notice={completionReason}
      className={cn(
        'flex items-start gap-2 rounded-lg border border-border bg-card/40 px-2.5 py-2 text-xs text-muted-foreground',
        hasPreviousContent ? 'mt-3' : 'mt-0'
      )}
    >
      <span className="relative mt-0.5 h-5 w-5 shrink-0 rounded-md border border-destructive/20 bg-destructive/10">
        <Icon
          name="triangle-alert"
          size={12}
          className="absolute left-1/2 top-1/2 block -translate-x-1/2 -translate-y-1/2 text-destructive"
        />
      </span>
      <div className="min-w-0">
        <div className="font-medium leading-snug text-foreground">{notice.title}</div>
        <div className="mt-0.5 leading-relaxed">{notice.description}</div>
      </div>
    </div>
  );
};

interface RenderedTranscriptItem {
  index: number;
  key: React.Key;
  size: number;
  start: number;
  item: ChatTranscriptItem;
}

interface RenderedMessageItem extends Omit<RenderedTranscriptItem, 'item'> {
  item: ChatTranscriptMessageItem;
}

type AssistantMessageActivity = 'streaming' | null;

interface ChatMessageRowProps {
  virtualMessage: RenderedMessageItem;
  measureElement: (el: HTMLElement | null) => void;
  assistantActivity: AssistantMessageActivity;
  showToolTraces: boolean;
  isEditing: boolean;
  messageImages: MessageImageAttachment[];
  isCopied: boolean;
  isHighlighted: boolean;
  onImageMouseDown: (event: React.MouseEvent<HTMLElement>) => void;
  onOpenImagePreview: (
    event: React.MouseEvent<HTMLElement>,
    image: MessageImageAttachment
  ) => void;
  onEditCancel: () => void;
  onCopy: (content: string, messageId: string) => Promise<void>;
  onRetryPersistence: (messageId: string) => Promise<void>;
  onDeleteUnsavedResponse: (messageId: string) => Promise<void>;
  onEditStart: (message: ChatMessage) => void;
  onRegenerate: (messageId: string, content: string) => Promise<void>;
  skillTurnFeedback?: SkillTurnFeedback | null;
  standaloneLaunchProgress?: StandaloneTaskLaunchProgress | null;
  privateCall?: ChatPrivateCallRequest;
}

const USER_CONTEXT_MENTION_PATTERN = COMPOSER_REFERENCE_PATTERN;

interface SavedComposerDraft {
  savedDraftText: string;
  savedDraftImages: MessageImageAttachment[];
  savedDraftContextRefs: ContextReference[];
}

const isComposerDraftEmpty = (draft: ComposerDraft): boolean =>
  draft.text.length === 0 && draft.images.length === 0 && draft.contextRefs.length === 0;

const composerDraftMatchesSavedDraft = (
  draft: ComposerDraft | null,
  savedDraft: SavedComposerDraft,
): boolean =>
  Boolean(draft && sameComposerSnapshot(draft, {
    text: savedDraft.savedDraftText,
    images: savedDraft.savedDraftImages,
    contextRefs: savedDraft.savedDraftContextRefs,
  }));

interface ComposerEditSession extends SavedComposerDraft {
  messageId: string;
  originalContent: string;
}

interface GoalComposerEditSession extends SavedComposerDraft {
  conversationId: string;
  goalId: string;
}

interface ComposerDraftSnapshot {
  text: string;
  contextRefs: ContextReference[];
}

type PromptHistoryEntry = ComposerDraftSnapshot;

const EMPTY_COMPOSER_DRAFT_SNAPSHOT: ComposerDraftSnapshot = {
  text: '',
  contextRefs: [],
};

const buildSnapshotContextRefData = (
  ref: PersistedContextReference,
): ContextReference['data'] => {
  if (ref.kind === 'agsdl' && ref.agsdl) return ref.agsdl;
  if (ref.kind === 'conversation') {
    return { conversationId: ref.conversationId ?? ref.id };
  }
  if (ref.kind === 'skill') {
    return {
      id: ref.id,
      name: ref.title,
      description: '',
      rootPath: ref.source?.rootPath ?? ref.skillFilePath ?? ref.id,
      skillFilePath: ref.skillFilePath ?? null,
      location: ref.location,
      source: ref.source ?? {
        kind: 'global',
        namespace: 'agents',
        projectId: null,
        projectName: null,
        rootPath: ref.skillFilePath ?? ref.id,
      },
      resources: [],
      scripts: [],
      contentHash: ref.contentHash,
      validationErrors: [],
      isValid: true,
    } satisfies SkillManifest;
  }

  if (ref.kind === 'file') {
    return {
      id: ref.id,
      path: ref.path ?? ref.id,
      relativePath: ref.relativePath ?? ref.title,
      projectId: ref.projectId ?? null,
      projectName: ref.projectName ?? null,
    } satisfies WorkspaceFileReference;
  }

  if (ref.kind === 'source') {
    return {
      id: ref.id,
      type: 'source_passage',
      scope: 'source',
      source: ref.sourceLabel ?? ref.subtitle ?? ref.title,
      title: ref.title,
      snippet: ref.snippet,
      content: ref.snippet,
      messageId: '',
      conversationId: '',
      timestamp: '',
      url: ref.url,
    };
  }

  if (ref.kind === 'plan-node') {
    return {
      id: ref.id,
      title: ref.title,
      type: 'task',
      status: 'pending',
      dependencies: [],
    } satisfies PlanNode;
  }

  return {
    id: ref.id,
    name: ref.title,
    color: '#8b8f98',
    parentBranch: null,
    projectId: ref.projectId ?? '',
    taskIds: [],
    status: 'pending',
  } satisfies PredictedBranch;
};

const cloneContextRefs = (
  refs: readonly (ContextReference | PersistedContextReference)[] | null | undefined
): ContextReference[] =>
  refs
    ? refs.map((ref) => ({
        id: ref.id,
        kind: ref.kind,
        title: ref.title,
        subtitle: ref.subtitle,
        data: structuredClone('data' in ref ? ref.data : buildSnapshotContextRefData(ref)),
      }))
    : [];

const resolveAssistantActivityAnchorId = (
  messages: ChatMessage[],
  preferredMessageId: string | null,
  allowLatestAssistantFallback: boolean,
): string | null => {
  if (
    preferredMessageId &&
    messages.some(
      (message) =>
        message.id === preferredMessageId && message.role === 'assistant',
    )
  ) {
    return preferredMessageId;
  }

  if (!allowLatestAssistantFallback) {
    return null;
  }

  const latestMessage = messages[messages.length - 1];
  return latestMessage?.role === 'assistant' ? latestMessage.id : null;
};

const UserMessageContent: React.FC<{ content: string; hiddenContext?: string; contextRefs?: PersistedContextReference[] }> = ({ content, hiddenContext, contextRefs }) => {
  const attached = contextRefs?.find(ref => ref.kind === "agsdl")?.agsdl;
  const selection = attached
    ? { title: attached.title, review: Boolean(attached.diagnostic) }
    : readAgsdlChatSelection(hiddenContext);
  const hasInlineSelection = Boolean(selection) && [...content.matchAll(new RegExp(COMPOSER_REFERENCE_PATTERN))].some(match =>
    match[1].toLowerCase() === 'agsdl' && (attached
      ? resolveReference(match, contextRefs)?.id === attached.id
      : !match[3] && match[2].trim() === selection?.title),
  );
  const lines = content.split('\n');

  return (
    <div data-user-message-content="true" className="break-words leading-[1.35]">
      {selection && !hasInlineSelection && <AgsdlSentSelection {...selection} />}
      {lines.map((line, lineIndex) => {
        const parts: React.ReactNode[] = [];
        let lastIndex = 0;
        let match: RegExpExecArray | null;
        const contextMentionPattern = new RegExp(USER_CONTEXT_MENTION_PATTERN);

        while ((match = contextMentionPattern.exec(line)) !== null) {
          if (match.index > lastIndex) {
            parts.push(line.slice(lastIndex, match.index));
          }

          const kind = match[1].toLowerCase() as ContextRefKind;
          const ref = resolveReference(match, contextRefs);
          const title = ref?.title ?? match[2]?.trim() ?? '';
          parts.push(
            !ref && match[3] ? title : <ContextReferenceChip
              key={`${lineIndex}-${match.index}-${title}`}
              kind={kind}
              title={title}
              surface="message"
            />
          );
          lastIndex = match.index + match[0].length;
        }

        if (lastIndex < line.length) {
          parts.push(line.slice(lastIndex));
        }

        return (
          <React.Fragment key={lineIndex}>
            {parts.length > 0 ? parts : line}
            {lineIndex < lines.length - 1 && <br />}
          </React.Fragment>
        );
      })}
    </div>
  );
};

const SkillTurnFeedbackRow: React.FC<{
  feedback?: SkillTurnFeedback | null;
}> = ({ feedback }) => {
  const { t } = useTranslation();
  if (!feedback || (feedback.loaded.length === 0 && feedback.warnings.length === 0)) {
    return null;
  }

  const loadedLabel =
    feedback.loaded.length === 1
      ? t('chat.skillFeedbackLoadedOne', '{{name}} loaded', {
          name: feedback.loaded[0]?.title ?? t('settings.skills', 'Skills'),
        })
      : t('chat.skillFeedbackLoadedMany', '{{count}} skills loaded', {
          count: feedback.loaded.length,
        });
  const primaryWarning = feedback.warnings[0];

  const handleAction = (action: SkillTurnFeedback['warnings'][number]['action']) => {
    if (action === 'open_settings') {
      useAppStore.getState().openSettings('skills');
      return;
    }
    if (action === 'refresh') {
      void useSkillsStore.getState().refreshSkills();
    }
  };

  return (
    <div
      data-testid="skill-turn-feedback"
      className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] leading-none text-muted-foreground/80"
    >
      {feedback.loaded.length > 0 && (
        <span
          className="inline-flex h-5 min-w-0 items-center gap-1 rounded-md border border-border/60 bg-background/35 px-1.5"
          title={feedback.loaded.map((item) => item.title).join(', ')}
        >
          <Icon name="sparkles" size={11} className="shrink-0 text-fuchsia-400" />
          <span className="truncate">{loadedLabel}</span>
        </span>
      )}
      {primaryWarning && (
        <span
          className="inline-flex h-5 min-w-0 items-center gap-1 rounded-md border border-amber-500/20 bg-amber-500/10 px-1.5 text-amber-700 dark:text-amber-300"
          title={feedback.warnings.map((item) => item.reason || item.title).join('\n')}
        >
          <Icon name="triangle-alert" size={11} className="shrink-0" />
          <span className="truncate">
            {primaryWarning.reason || t('chat.skillFeedbackBlocked', 'Skill context blocked')}
          </span>
          {primaryWarning.action && (
            <button
              type="button"
              onClick={() => handleAction(primaryWarning.action)}
              className="ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-current/80 transition-colors hover:bg-background/40 hover:text-current"
              title={
                primaryWarning.action === 'refresh'
                  ? t('common.refresh', 'Refresh')
                  : t('skills.openSettings', 'Open Settings')
              }
              aria-label={
                primaryWarning.action === 'refresh'
                  ? t('common.refresh', 'Refresh')
                  : t('skills.openSettings', 'Open Settings')
              }
            >
              <Icon
                name={primaryWarning.action === 'refresh' ? 'refresh-cw' : 'settings'}
                size={10}
              />
            </button>
          )}
        </span>
      )}
    </div>
  );
};

const ArchitectActionMessage: React.FC<{ action: ArchitectButtonAction }> = ({ action }) => (
  <div
    data-testid="architect-action-message"
    data-architect-action-id={action.id}
    className="flex w-full items-center gap-3 py-0.5 text-xs text-muted-foreground"
  >
    <span className="h-px min-w-4 flex-1 bg-border/60" aria-hidden="true" />
    <span className="inline-flex max-w-full min-w-0 items-center gap-2 rounded-full border border-border/70 bg-background px-2.5 py-1.5 shadow-sm">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
        <Icon name={action.icon} size={12} />
      </span>
      <span className="min-w-0 truncate">
        <span className="font-medium text-foreground/90">{action.label}</span>
        <span className="mx-1.5 text-muted-foreground/45">·</span>
        <span className="text-muted-foreground">{action.displayDescription}</span>
      </span>
    </span>
    <span className="h-px min-w-4 flex-1 bg-border/60" aria-hidden="true" />
  </div>
);

export const ChatMessageRowBase: React.FC<ChatMessageRowProps> = ({
  virtualMessage,
  measureElement,
  assistantActivity,
  showToolTraces,
  isEditing,
  messageImages,
  isCopied,
  isHighlighted,
  onImageMouseDown,
  onOpenImagePreview,
  onEditCancel,
  onCopy,
  onRetryPersistence,
  onDeleteUnsavedResponse,
  onEditStart,
  onRegenerate,
  skillTurnFeedback,
  standaloneLaunchProgress,
  privateCall,
}) => {
  const { t } = useTranslation();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const message = virtualMessage.item.message;
  const hasSystemCard = useCitationsStore(state => message.role === 'assistant' && state.citations.some(citation =>
    citation.messageId === message.id && citation.source.startsWith('macro-system-artifact:'),
  ));
  const historicalDate = message.portable_history ? messageDisplayDate(message) : null;
  const observedRow = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => retainArchiveImages(messageImages), [messageImages]);
  useEffect(() => {
    if (!observedRow.current || message.portable_history || message.role !== 'assistant' || !message.content || assistantActivity || message.persistence_state === 'failed' || message.persistence_state === 'retrying') return;
    // Capture this rendered message, before asynchronous reads can see a new turn.
    const displayed = { ...message };
    return observeConversationMessage(observedRow.current, () => {
      void acknowledgeDisplayedConversation(displayed.conversation_id, [displayed])
        .then(() => useChatStore.getState().refreshConversationMetadata()).catch(() => undefined);
    });
  }, [message, assistantActivity]);
  const citedConversations = message.context_refs?.filter(
    (ref) => ref.kind === 'conversation' && ref.conversationId && ref.snippet,
  ) ?? [];
  const questionnaireResponseSummary = message.portable_history ? undefined : message.questionnaire_response_summary;
  const isQuestionnaireResponseMessage = Boolean(questionnaireResponseSummary);
  const architectActionMessage =
    !message.portable_history && message.role === 'user'
      ? resolveArchitectButtonActionFromContent(message.content, t)
      : null;
  const isArchitectActionMessage = Boolean(architectActionMessage);
  const hasAssistantActivity =
    !message.portable_history &&
    message.role === 'assistant' &&
    assistantActivity !== null;
  const hasAssistantCompletionNotice =
    !message.portable_history &&
    message.role === 'assistant' &&
    Boolean(message.completion_reason && message.completion_reason !== 'completed');
  const hasAssistantVisibleBody =
    message.role === 'assistant' &&
    (message.content.trim().length > 0 ||
      (showToolTraces && (message.tool_traces?.length ?? 0) > 0));
  const hasAssistantPersistenceFailure =
    !message.portable_history &&
    message.role === 'assistant' &&
    (message.persistence_state === 'failed' || message.persistence_state === 'retrying');
  const isRetryingAssistantPersistence = message.persistence_state === 'retrying';

  return (
    <div
      ref={(element) => { observedRow.current = element; measureElement(element); }}
      data-index={virtualMessage.index}
      data-chat-message-role={message.role}
      data-scroll-magnet-anchor={message.id}
      id={`chat-message-${message.id}`}
      className={cn(
        'absolute left-0 top-0 w-full rounded-lg transition-colors duration-500',
        isHighlighted && 'bg-primary/10 ring-1 ring-primary/40'
      )}
      style={{ transform: `translateY(${virtualMessage.start}px)` }}
    >
      <div
        className={cn(
          'relative transition-all duration-200',
          message.role === 'user'
            ? isArchitectActionMessage
              ? 'mx-auto max-w-2xl'
              : 'ml-auto mr-0 max-w-lg'
            : 'mr-auto ml-0 max-w-none'
        )}
      >
        <div
          data-chat-message-bubble="true"
          className={cn(
            'relative rounded-lg group',
            message.role === 'user'
              ? isQuestionnaireResponseMessage || isArchitectActionMessage
                ? 'bg-transparent border-0'
                : 'bg-muted/80 border border-border/50'
              : 'bg-transparent border-0',
            isEditing
              ? 'p-2'
              : message.role === 'assistant'
                ? hasAssistantPersistenceFailure
                  ? 'p-2 pb-2'
                  : hasAssistantCompletionNotice
                  ? 'p-2 pb-10'
                  : 'p-2 pb-6'
                : isArchitectActionMessage
                  ? 'p-0'
                : 'p-2 pb-9'
          )}
        >
          {isEditing ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Icon name="edit" size={12} className="shrink-0 text-muted-foreground/80" />
              <span className="min-w-0 flex-1 truncate">
                {t(
                  'chat.messageEditingInComposer',
                  'Editing in composer'
                )}
              </span>
              <button
                type="button"
                onClick={onEditCancel}
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                title={t('common.cancel')}
                aria-label={t('common.cancel')}
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <div className={cn("text-sm leading-relaxed text-foreground", hasSystemCard &&
              "[&_[data-testid=tool-traces-completed]]:my-1 [&_[data-testid=tool-traces-completed]]:border-transparent [&_[data-testid=tool-traces-completed]]:bg-transparent [&_[data-testid=tool-traces-completed]]:px-0 [&_[data-testid=tool-traces-completed-trigger]]:py-1")}>
              {message.portable_history ? (
                <HistoricalMessageContent content={message.content} date={historicalDate} />
              ) : message.role === 'assistant' ? (
                <>
                  <MarkdownRenderer
                    content={message.content}
                    toolTraces={showToolTraces ? message.tool_traces : undefined}
                    isStreaming={assistantActivity === 'streaming'}
                  />
                  {hasSystemCard && <React.Suspense fallback={null}>
                    <SystemConversationCards messageId={message.id} conversationId={message.conversation_id} />
                  </React.Suspense>}
                  <AssistantCompletionNotice
                    completionReason={message.completion_reason}
                    hasPreviousContent={hasAssistantVisibleBody}
                  />
                  {hasAssistantPersistenceFailure && (
                    <div
                      data-chat-unsaved-assistant-response={message.persistence_state}
                      role="status"
                      className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs"
                    >
                      <div className="flex items-start gap-2">
                        <Icon
                          name={isRetryingAssistantPersistence ? 'loader' : 'triangle-alert'}
                          size={13}
                          className={cn(
                            'mt-0.5 shrink-0 text-amber-600 dark:text-amber-300',
                            isRetryingAssistantPersistence && 'animate-spin',
                          )}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-amber-800 dark:text-amber-200">
                            {isRetryingAssistantPersistence
                              ? t('chat.unsavedAssistant.saving', 'Saving response...')
                              : t('chat.unsavedAssistant.label', 'Not saved')}
                          </div>
                          {!isRetryingAssistantPersistence && (
                            <div className="mt-0.5 break-words text-muted-foreground">
                              {message.persistence_error || t(
                                'chat.unsavedAssistant.description',
                                'Macro could not save this response. Retry or remove it before sending another message.',
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void onRetryPersistence(message.id)}
                          disabled={isRetryingAssistantPersistence}
                          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2 font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-wait disabled:opacity-50"
                        >
                          <Icon name="refresh-cw" size={11} />
                          {t('common.retry', 'Retry')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void onCopy(message.content, message.id)}
                          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2 font-medium text-foreground transition-colors hover:bg-accent"
                        >
                          <Icon name="copy" size={11} />
                          {t('common.copy', 'Copy')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void onDeleteUnsavedResponse(message.id)}
                          disabled={isRetryingAssistantPersistence}
                          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-destructive/30 bg-background px-2 font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:cursor-wait disabled:opacity-50"
                        >
                          <Icon name="trash" size={11} />
                          {t('common.delete', 'Delete')}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : architectActionMessage ? (
                <ArchitectActionMessage action={architectActionMessage} />
              ) : questionnaireResponseSummary ? (
                <Suspense fallback={null}>
                  <QuestionnaireResponseSummary summary={questionnaireResponseSummary} />
                </Suspense>
              ) : (
                <>
                  <UserMessageContent content={message.content} hiddenContext={message.hidden_context} contextRefs={message.context_refs} />
                  {message.role === 'user' && citedConversations.length > 0 && (
                    <details className="mt-2 rounded-md border border-border/60 bg-background/40 px-2 py-1.5 text-xs">
                      <summary className="cursor-pointer text-muted-foreground">
                        {t('chat.conversationSourcesUsed', '{{count}} cited conversation sources', { count: citedConversations.length })}
                      </summary>
                      <div className="mt-2 space-y-2">
                        {citedConversations.map((ref) => (
                          <div key={ref.id} className="border-t border-border/50 pt-2">
                            <div className="font-medium">{ref.title}</div>
                            <div className="text-[10px] text-muted-foreground">{ref.conversationId} · {ref.sourceUpdatedAt}</div>
                            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-sans text-xs text-foreground/80">{ref.snippet}</pre>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </>
              )}
              {message.role === 'user' && !message.portable_history && !questionnaireResponseSummary && !architectActionMessage && (
                <SkillTurnFeedbackRow feedback={skillTurnFeedback} />
              )}
              {(message.role === 'user' || message.portable_history) && messageImages.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {messageImages.map((image) => (
                    <button
                      key={image.id}
                      type="button"
                      onMouseDown={onImageMouseDown}
                      onClick={(event) => onOpenImagePreview(event, image)}
                      className="relative w-14 h-14 rounded-md border border-border overflow-hidden bg-muted/30 hover:opacity-90 transition-opacity"
                      title={t('chat.openImage', 'Open image')}
                    >
                      <img src={image.dataUrl} alt={t('chat.attachedImage', 'Attached image')} className="w-full h-full object-cover" />
                    </button>
                  ))}
                </div>
              )}
              {message.portable_history && <button type="button" className="mt-2 text-xs text-muted-foreground underline" onClick={() => setArchiveOpen(true)}>{t('chat.archive.resources')}</button>}
              {archiveOpen && (
                <Suspense fallback={null}>
                  <ArchiveReaderDialog key={`${message.conversation_id}:${message.id}`} conversationId={message.conversation_id} messageId={message.id} onClose={() => setArchiveOpen(false)} />
                </Suspense>
              )}
              {hasAssistantActivity && (
                <span
                  data-chat-assistant-activity="true"
                  className="inline-block w-2 h-4 bg-primary/60 animate-pulse ml-1"
                />
              )}
            </div>
          )}

          {message.role === 'user' && !isEditing && !architectActionMessage && (
            <div className="absolute bottom-2 right-2 flex items-center gap-1">
              <button
                onClick={() => void onCopy(message.content, message.id)}
                className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-accent transition-colors"
                title={t('common.copy') || 'Copy'}
              >
                <Icon
                  name="copy"
                  size={12}
                  className={cn(
                    'transition-colors',
                    isCopied ? 'text-green-500' : 'text-muted-foreground hover:text-foreground'
                  )}
                />
              </button>
              {!message.portable_history && (
                <>
                  <button
                    onClick={() => onEditStart(message)}
                    className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-accent transition-colors"
                    title={t('common.edit')}
                  >
                    <Icon name="edit" size={12} className="text-muted-foreground hover:text-foreground transition-colors" />
                  </button>
                  <button
                    onClick={() => void onRegenerate(message.id, message.content)}
                    className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-accent transition-colors"
                    title={t('common.regenerate') || 'Regenerate'}
                  >
                    <Icon name="refresh-cw" size={12} className="text-muted-foreground hover:text-foreground transition-colors" />
                  </button>
                </>
              )}
            </div>
          )}

          {message.role === 'assistant' && !isEditing && !hasAssistantPersistenceFailure && (
            <div className="absolute bottom-1 right-2 flex items-center gap-1">
              <button
                onClick={() => void onCopy(message.content, message.id)}
                className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-accent transition-colors"
                title={t('common.copy') || 'Copy raw'}
              >
                <Icon
                  name="copy"
                  size={12}
                  className={cn(
                    'transition-colors',
                    isCopied ? 'text-green-500' : 'text-muted-foreground hover:text-foreground'
                  )}
                />
              </button>
            </div>
          )}
        </div>
      </div>
      {privateCall && <PrivateAccessCard key={privateCall.id} request={privateCall}
        onReply={value => replyToChatPrivateCall(privateCall.id, value)} />}
      {message.role === 'user' && !message.portable_history && standaloneLaunchProgress && (
        <div
          data-testid="standalone-task-launch-progress-container"
          className="mx-auto w-full max-w-sm"
        >
          <StandaloneTaskLaunchProgressCard
            progress={standaloneLaunchProgress}
            onRetry={() => void onRegenerate(message.id, message.content)}
          />
        </div>
      )}
    </div>
  );
};

const MemoizedChatMessageRow = React.memo(
  ChatMessageRowBase,
  (prev, next) =>
    prev.virtualMessage.item === next.virtualMessage.item &&
    prev.virtualMessage.start === next.virtualMessage.start &&
    prev.isEditing === next.isEditing &&
    prev.messageImages === next.messageImages &&
    prev.isCopied === next.isCopied &&
    prev.isHighlighted === next.isHighlighted &&
    prev.assistantActivity === next.assistantActivity &&
    prev.showToolTraces === next.showToolTraces &&
    prev.measureElement === next.measureElement &&
    prev.onImageMouseDown === next.onImageMouseDown &&
    prev.onOpenImagePreview === next.onOpenImagePreview &&
    prev.onEditCancel === next.onEditCancel &&
    prev.onCopy === next.onCopy &&
    prev.onEditStart === next.onEditStart &&
    prev.onRegenerate === next.onRegenerate &&
    prev.onRetryPersistence === next.onRetryPersistence &&
    prev.onDeleteUnsavedResponse === next.onDeleteUnsavedResponse &&
    prev.skillTurnFeedback === next.skillTurnFeedback &&
    prev.standaloneLaunchProgress === next.standaloneLaunchProgress &&
    prev.privateCall === next.privateCall
);

/**
 * ChatZone - Main chat interface used across all modes
 *
 * PERFORMANCE: Lazy loaded via ModeRouter, though shared across all modes
 * Critical component that should load quickly once needed
 */
// Keep row actions stable while calling the handler from the latest committed render.
function useMessageAction<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
  const handlerRef = useRef(handler);
  useLayoutEffect(() => {
    handlerRef.current = handler;
  });
  return useCallback((...args: Args) => handlerRef.current(...args), []);
}

const ChatZone: React.FC<ChatZoneProps> = ({ headerActions }) => {
  const { t: agsdlT } = useAgsdlTranslation();
  const { t } = useTranslation();
  const runtimeCapabilities = getServiceRuntimeCapabilities();
  const {
    mode,
    agentType,
    setAgentType,
    selectedGroupId,
    selectedProjectId,
    selectedTaskId,
    standaloneProjects,
    projectGroups,
    getProjectById,
    activeArchitectPlanId: legacyPlanId,
    activePlanContext: legacyPlanContext,
    openProjectModal,
    setLeftPanelOpen,
  } = useAppStore(useShallow((state) => ({
    mode: state.mode,
    agentType: state.agentType,
    setAgentType: state.setAgentType,
    selectedGroupId: state.selectedGroupId,
    selectedProjectId: state.selectedProjectId,
    selectedTaskId: state.selectedTaskId,
    standaloneProjects: state.standaloneProjects ?? [],
    projectGroups: state.projectGroups,
    getProjectById: state.getProjectById,
    activeArchitectPlanId: state.activeArchitectPlanId,
    activePlanContext: state.activePlanContext,
    openProjectModal: state.openProjectModal,
    setLeftPanelOpen: state.setLeftPanelOpen,
  })));
  const {
    conversations,
    messages,
    selectedConversationId,
    activeContextKey,
    selectedConversationContextKey,
    selectedConversationRuntime,
    standaloneTaskLaunchByConversationId,
    conversationCompactionStatusById,
    sessionCompactionEventsByConversationId,
    contextDiagnosticsByConversationId,
    messagesByConversationId,
    createConversation,
    ensureConversationForCurrentMode,
    hydrationStatus,
    restoreStatus,
    lastError,
    toolApprovalRecoveryError,
    dismissToolApprovalRecoveryError,
    stopStreaming,
    hasQueuedMessages,
    sendMessage,
    submitDuringActiveTurn = async () => 'steered' as const,
    clearLastError,
    clearConversationRuntimeError,
    retryAssistantPersistence,
    deleteUnsavedAssistantResponse,
    editMessage,
    getAgentCodeReplayPreview,
    restoreAgentCodeForReplay,
    rollbackPendingAgentCodeReplay,
    getMessageImages,
    setMessageImages,
    architectPlanNamingRecovery,
    dismissArchitectPlanNamingRecovery = () => undefined,
    submitArchitectPlanManualName,
    composerContextRefs,
    skillTurnFeedbackByMessageId,
    addComposerContextRef,
    clearComposerContextRefs,
    questionnaireDraftsByConversationId,
    activePendingToolApproval,
    approvePendingToolApprovalOnce,
    approvePendingToolApprovalForConversation,
    denyPendingToolApproval,
    startQuestionnaireResponseEdit,
    cancelQuestionnaireSession,
    setActiveQuestionnaireStep,
    setActiveQuestionnaireDraftText,
    recordActiveQuestionnaireAnswer,
    submitActiveQuestionnaire,
    compactConversationNow,
    refreshConversationContextDiagnostics,
    peekComposerDraft,
    acknowledgeComposerDraft,
    saveComposerDraftForContext = () => undefined,
    getComposerDraftForContext = () => null,
    clearComposerDraftForContext = () => undefined,
    migrateComposerDraftContext = () => undefined,
    replaceComposerContextRefs = () => undefined,
    resolveComposerDraftConversationId = (conversationId: string) => conversationId,
    draftConversationId,
  } = useChatStore(useShallow((state) => ({
    conversations: state.conversations,
    messages: state.messages,
    selectedConversationId: state.selectedConversationId,
    draftConversationId: state.selectedConversationId
      ? state.resolveComposerDraftConversationId?.(state.selectedConversationId) ?? state.selectedConversationId
      : null,
    activeContextKey: state.activeContextKey,
    selectedConversationContextKey: state.selectedConversationContextKey,
    selectedConversationRuntime: state.selectedConversationId
      ? state.getConversationRuntime(state.selectedConversationId)
      : state.getConversationRuntime(''),
    standaloneTaskLaunchByConversationId:
      state.standaloneTaskLaunchByConversationId ?? {},
    conversationCompactionStatusById: state.conversationCompactionStatusById,
    sessionCompactionEventsByConversationId:
      state.sessionCompactionEventsByConversationId,
    contextDiagnosticsByConversationId: state.contextDiagnosticsByConversationId,
    messagesByConversationId: state.messagesByConversationId ?? {},
    createConversation: state.createConversation,
    ensureConversationForCurrentMode: state.ensureConversationForCurrentMode,
    hydrationStatus: state.hydrationStatus,
    restoreStatus: state.restoreStatus,
    lastError: state.lastError,
    toolApprovalRecoveryError: state.toolApprovalRecoveryError,
    dismissToolApprovalRecoveryError: state.dismissToolApprovalRecoveryError,
    stopStreaming: state.stopStreaming,
    hasQueuedMessages: (state.queuedSubmissionPreviews ?? []).some(entry => entry.conversationId === state.selectedConversationId),
    sendMessage: state.sendMessage,
    submitDuringActiveTurn: state.submitDuringActiveTurn,
    clearLastError: state.clearLastError,
    clearConversationRuntimeError: state.clearConversationRuntimeError,
    retryAssistantPersistence: state.retryAssistantPersistence,
    deleteUnsavedAssistantResponse: state.deleteUnsavedAssistantResponse,
    editMessage: state.editMessage,
    getAgentCodeReplayPreview: state.getAgentCodeReplayPreview,
    restoreAgentCodeForReplay: state.restoreAgentCodeForReplay,
    rollbackPendingAgentCodeReplay: state.rollbackPendingAgentCodeReplay,
    getMessageImages: state.getMessageImages,
    setMessageImages: state.setMessageImages,
    architectPlanNamingRecovery: state.architectPlanNamingRecovery,
    dismissArchitectPlanNamingRecovery: state.dismissArchitectPlanNamingRecovery,
    submitArchitectPlanManualName: state.submitArchitectPlanManualName,
    composerContextRefs: state.composerContextRefs,
    skillTurnFeedbackByMessageId: state.skillTurnFeedbackByMessageId,
    addComposerContextRef: state.addComposerContextRef,
    clearComposerContextRefs: state.clearComposerContextRefs,
    questionnaireDraftsByConversationId: state.questionnaireDraftsByConversationId,
    activePendingToolApproval: state.selectedConversationId
      ? state.pendingToolApprovalByConversationId[state.selectedConversationId] ?? null
      : null,
    approvePendingToolApprovalOnce: state.approvePendingToolApprovalOnce,
    approvePendingToolApprovalForConversation:
      state.approvePendingToolApprovalForConversation,
    denyPendingToolApproval: state.denyPendingToolApproval,
    startQuestionnaireResponseEdit: state.startQuestionnaireResponseEdit,
    cancelQuestionnaireSession: state.cancelQuestionnaireSession,
    setActiveQuestionnaireStep: state.setActiveQuestionnaireStep,
    setActiveQuestionnaireDraftText: state.setActiveQuestionnaireDraftText,
    recordActiveQuestionnaireAnswer: state.recordActiveQuestionnaireAnswer,
    submitActiveQuestionnaire: state.submitActiveQuestionnaire,
    compactConversationNow: state.compactConversationNow,
    refreshConversationContextDiagnostics:
      state.refreshConversationContextDiagnostics,
    peekComposerDraft: state.peekComposerDraft,
    acknowledgeComposerDraft: state.acknowledgeComposerDraft,
    saveComposerDraftForContext: state.saveComposerDraftForContext,
    getComposerDraftForContext: state.getComposerDraftForContext,
    clearComposerDraftForContext: state.clearComposerDraftForContext,
    migrateComposerDraftContext: state.migrateComposerDraftContext,
    resolveComposerDraftConversationId: state.resolveComposerDraftConversationId,
    replaceComposerContextRefs: state.replaceComposerContextRefs,
  })));
  const { mark: markPerformance } = usePerformanceMonitor();

  const { selectedProviderId, selectedModelId, selectedReasoningEffort, nativeToolsSupported } = useProviderStore(useShallow((state) => ({
    selectedProviderId: state.selectedProviderId,
    selectedModelId: state.selectedModelId,
    selectedReasoningEffort: state.selectedReasoningEffort,
    nativeToolsSupported: state.selectedSupportsNativeToolCalling(),
  })));
  const {
    activeConversationGoal,
    hydrateConversationGoal,
  } = useConversationGoalStore(useShallow((state) => ({
    activeConversationGoal: selectedConversationId
      ? state.goalsByConversationId[selectedConversationId] ?? null
      : null,
    hydrateConversationGoal: state.hydrateGoal,
  })));
  const promptHistoryNavigationMode = useShortcutsStore((state) => state.promptHistoryNavigationMode);
  const activeTurnSendBehavior = useShortcutsStore((state) => state.activeTurnSendBehavior ?? 'steer');
  const secondarySendBinding = useShortcutBinding('chat.secondarySend');
  const speechLanguage = useSpeechToTextStore((state) => state.language);
  const { tasks, startTask } = useTaskStore(useShallow((state) => ({
    tasks: state.tasks,
    startTask: state.startTask,
  })));
  const selectedTask = useMemo(
    () => tasks.find((task) => task.id === selectedTaskId) ?? null,
    [tasks, selectedTaskId]
  );
  const nextDemoTask = demoWorkflowJourney && mode === 'Implement' && selectedTask?.status === 'Completed' && !selectedTask.id.startsWith('demo-')
    ? tasks.find(task => task.plan_id === selectedTask.plan_id && task.dependencies.includes(selectedTask.id))
    : undefined;
  const libraryDraft = useArchitectLibraryStore(state => state.draft);
  const libraryDraftStatus = useArchitectLibraryStore(state => state.draftStatus);
  const isArchitectLibraryEmpty = useArchitectLibraryStore(({ projects }) => projects.status === "ready" && projects.value.length === 0);
  const libraryVersionNumber = useArchitectLibraryStore(s => s.versionNumber);
  const libraryMode = mode === "Architect" && !demoWorkflowJourney;
  const activeArchitectPlanId = libraryMode ? libraryDraft?.id : legacyPlanId;
  const releaseDemo = demoWorkflowJourney && mode === 'Architect' && activeArchitectPlanId === 'demo-release';
  const transcriptDemo = demoWorkflowJourney && mode === 'Implement' && selectedTask?.id === 'demo-transcript';
  const activePlanContext = libraryMode ? null : legacyPlanContext;
  const isArchitectPlanSelectionMissing = mode === 'Architect' && !activeArchitectPlanId;
  const isArchitectLibrarySelectionMissing = libraryMode && isArchitectPlanSelectionMissing;
  const shouldShowContextControlsForActiveContext = shouldShowContextControls({
    mode,
    selectedConversationId,
    selectedTaskId,
    activeArchitectPlanId,
  });

  const [inputValue, setInputValue] = useState('');
  const [openModelSelector, setOpenModelSelector] = useState<'model' | 'reasoning' | null>(null);
  useEffect(() => {
    setOpenModelSelector(null);
  }, [selectedConversationId, selectedProviderId, selectedModelId]);
  const [composerSubmissionErrors, setComposerSubmissionErrors] =
    useState<Partial<Record<string, ServiceError>>>({});
  const clearComposerSubmissionError = useCallback((contextKey: string) => {
    setComposerSubmissionErrors((current) => {
      if (!current[contextKey]) return current;
      const next = { ...current };
      delete next[contextKey];
      return next;
    });
  }, []);
  const [composerEditSession, setComposerEditSession] =
    useState<ComposerEditSession | null>(null);
  const [goalComposerEditSession, setGoalComposerEditSession] =
    useState<GoalComposerEditSession | null>(null);
  const goalComposerEditSessionRef = useRef<GoalComposerEditSession | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const copyFeedbackTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyFeedbackTimeoutRef.current !== null) clearTimeout(copyFeedbackTimeoutRef.current);
  }, []);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [composerImages, setComposerImages] = useState<MessageImageAttachment[]>([]);
  const [isAttachingFiles, setIsAttachingFiles] = useState(false);
  const attachmentImportInFlightRef = useRef(false);
  const [manualCompactionPhase, setManualCompactionPhase] =
    useState<ManualCompactionPhase>('idle');
  const [manualCompactionFeedback, setManualCompactionFeedback] =
    useState<ManualCompactionResult | null>(null);

  // Lexical composer ref
  const composerEditorRef = useRef<ComposerEditorHandle>(null);
  const composerFileInputRef = useRef<HTMLInputElement>(null);
  const pendingSpeechInsertionRef = useRef<SpeechComposerInsertion | null>(null);
  const activeTurnSubmissionInFlightRef = useRef(false);
  const runtimeCaptureInFlightRef = useRef(false);
  const contextRefreshInFlightRef = useRef(false);
  const wasContextStreamingRef = useRef(false);
  const standaloneTaskBuildResetRef = useRef<string | null>(null);

  const [executionGraphTask, setExecutionGraphTask] = useState<CatalogedImplementTask | null>(null);
  const [previewImage, setPreviewImage] = useState<{ image: MessageImageAttachment; release(): void } | null>(null);
  const previewOwners = useRef(new Set<() => void>());
  const [archiveReaderOpen, setArchiveReaderOpen] = useState(false);
  const [transferPorts, setTransferPorts] = useState<ConsumerReaderPorts | null>(null);
  const connectReady = usePilotStore(state => state.status === 'connected');
  useLayoutEffect(() => {
    for (const release of previewOwners.current) {
      if (release !== previewImage?.release) { release(); previewOwners.current.delete(release); }
    }
    return () => { previewImage?.release(); };
  }, [previewImage]);
  useEffect(() => () => { for (const release of previewOwners.current) release(); previewOwners.current.clear(); }, []);
  useEffect(() => onArchiveReadersRetiring(() => setPreviewImage(null)), []);
  const [promptHistoryIndex, setPromptHistoryIndex] = useState<number | null>(null);
  const [draftBeforeHistory, setDraftBeforeHistory] = useState<ComposerDraftSnapshot>(
    EMPTY_COMPOSER_DRAFT_SNAPSHOT
  );
  const pendingPromptHistoryTextRef = useRef<string | null>(null);
  const composerDraftContextKey = draftConversationId
    ? `conversation:${draftConversationId}`
    : activeContextKey
      ? `context:${activeContextKey}`
      : `context:mode:${mode}`;
  useEffect(() => {
    pendingSpeechInsertionRef.current = null;
  }, [composerDraftContextKey]);
  const activeComposerDraftContextKeyRef = useRef<string | null>(null);
  const renderedComposerDraftContextKeyRef = useRef(composerDraftContextKey);
  const skipComposerDraftPersistenceRef = useRef(false);
  const pendingSentComposerDraftContextKeysRef = useRef(new Set<string>());
  // A first Architect draft moves to its conversation once the plan references it.
  const isComposerDraftHandoff = useCallback((fromKey: string | null, toKey: string) =>
    Boolean(fromKey?.startsWith('conversation:')) &&
    `conversation:${resolveComposerDraftConversationId(fromKey!.slice('conversation:'.length))}` === toKey,
  [resolveComposerDraftConversationId]);
  const composerDraftRevisionRef = useRef(0);
  const latestComposerDraftRef = useRef({
    text: '',
    images: [] as MessageImageAttachment[],
    contextRefs: [] as ContextReference[],
  });
  const [isTaskTodoDropdownOpen, setIsTaskTodoDropdownOpen] = useState(false);
  const [
    architectPlanSelectorState,
    setArchitectPlanSelectorState,
  ] = useState<ArchitectPlanSelectorStateDetail | null>(null);
  const missingArchitectPlanActionRef = useRef<HTMLButtonElement | null>(null);
  const taskTodoDropdownRef = useRef<HTMLDivElement | null>(null);
  const currentMessages = useMemo(
    () =>
      selectedConversationId
        ? messagesByConversationId[selectedConversationId] ??
          messages.filter((message) => message.conversation_id === selectedConversationId)
        : EMPTY_RENDER_MESSAGES,
    [messages, messagesByConversationId, selectedConversationId]
  );
  const citations = useCitationsStore((state) => state.citations);
  const addCitationAndPersist = useCitationsStore((state) => state.addCitationAndPersist);
  const removeCitation = useCitationsStore((state) => state.removeCitation);
  const composerFileCitations = useMemo(
    () => selectedConversationId
      ? citations.filter(
          (citation) =>
            citation.conversationId === selectedConversationId &&
            citation.scope === 'context' &&
            citation.type === 'file',
        )
      : [],
    [citations, selectedConversationId],
  );
  const hasUnsavedAssistantResponse = useMemo(
    () =>
      currentMessages.some(
        (message) =>
          message.role === 'assistant' &&
          (message.persistence_state === 'failed' ||
            message.persistence_state === 'retrying'),
      ),
    [currentMessages],
  );
  const activeStandaloneLaunchProgress = selectedConversationId
    ? standaloneTaskLaunchByConversationId[selectedConversationId]
    : undefined;
  const visibleStandaloneLaunchProgress = useMemo(() => {
    if (!activeStandaloneLaunchProgress) return undefined;
    const kickoffMessageIndex = currentMessages.findIndex(
      (message) => message.id === activeStandaloneLaunchProgress.userMessageId
    );
    if (kickoffMessageIndex < 0) return activeStandaloneLaunchProgress;
    const agentHasStartedReplying = currentMessages
      .slice(kickoffMessageIndex + 1)
      .some((message) => message.role === 'assistant');
    return agentHasStartedReplying ? undefined : activeStandaloneLaunchProgress;
  }, [activeStandaloneLaunchProgress, currentMessages]);
  const showManualDraftComposerNotice = Boolean(
    mode === 'Implement' &&
      isManualDraftPendingInitialization(selectedTask) &&
      !activeStandaloneLaunchProgress &&
      !currentMessages.some((message) => message.role === 'user')
  );

  useEffect(() => {
    if (
      mode !== 'Implement' ||
      !selectedTask ||
      selectedTask.task_source !== 'standalone'
    ) {
      if (selectedTask?.task_source !== 'standalone') {
        standaloneTaskBuildResetRef.current = null;
      }
      return;
    }

    if (standaloneTaskBuildResetRef.current === selectedTask.id) {
      return;
    }

    standaloneTaskBuildResetRef.current = selectedTask.id;
    if (agentType !== 'build') {
      setAgentType('build');
    }
  }, [agentType, mode, selectedTask, setAgentType]);
  const activeCompactionStatus = selectedConversationId
    ? conversationCompactionStatusById[selectedConversationId]
    : undefined;
  const activeSessionCompactionEvents = selectedConversationId
    ? sessionCompactionEventsByConversationId[selectedConversationId] ??
      EMPTY_SESSION_COMPACTION_EVENTS
    : EMPTY_SESSION_COMPACTION_EVENTS;
  const contextDiagnostics = selectedConversationId
    ? contextDiagnosticsByConversationId[selectedConversationId]
    : undefined;
  const activeCompactionPhase = activeCompactionStatus?.phase ?? null;
  const isRuntimeCompacting =
    isChatTranscriptCompactionProgressPhase(activeCompactionPhase);
  const isContextStreaming = selectedConversationRuntime.phase === 'streaming';
  const isPreparingSend = selectedConversationRuntime.phase === 'preparing';
  const isBusySending = isContextStreaming || isPreparingSend;
  const isPersistingAssistantResponse =
    selectedConversationRuntime.phase === 'persisting';
  const isConversationMutationPending =
    isBusySending || isPersistingAssistantResponse;
  const isManualCompacting = manualCompactionPhase !== 'idle';
  const isActiveContextCompacting = isRuntimeCompacting || isManualCompacting;
  const isContextOverflowRecovering =
    selectedConversationRuntime.phase === 'overflow_recovery';
  const runtimeAssistantMessageId =
    selectedConversationRuntime.assistantMessageId ?? null;
  const activeTranscriptCompactionPhase =
    isRuntimeCompacting
      ? activeCompactionPhase
      : null;
  const activeTranscriptProgressPhase = activeTranscriptCompactionPhase;
  const manualCompactionActivityLabel =
    manualCompactionPhase === 'analyzing' && !isRuntimeCompacting
      ? t('chat.manualCompaction.analyzing', 'Analyse du contexte...')
      : undefined;
  const manualCompactionDisabledReason = useMemo(() => {
    const userTurnCount = currentMessages.reduce(
      (count, message) => count + (message.role === 'user' ? 1 : 0),
      0,
    );

    if (userTurnCount <= MANUAL_COMPACTION_RETAINED_USER_TURNS) {
      return t(
        'chat.manualCompaction.disabledNotEnoughHistory',
        "Macro garde les {{count}} derniers tours utilisateur; ajoutez plus d'historique avant de compacter.",
        { count: MANUAL_COMPACTION_RETAINED_USER_TURNS },
      );
    }

    const footprint =
      contextDiagnostics?.footprintAfter ?? contextDiagnostics?.footprintBefore;
    const pressurePhase =
      contextDiagnostics?.phase === 'too_large' ||
      contextDiagnostics?.phase === 'needs_manual_compaction' ||
      contextDiagnostics?.phase === 'blocked';

    if (
      contextDiagnostics?.status === 'ready' &&
      footprint?.threshold === 'none' &&
      !pressurePhase
    ) {
      return t(
        'chat.manualCompaction.disabledBelowThreshold',
        'Le contexte est trop léger pour un compactage utile.',
      );
    }

    return null;
  }, [contextDiagnostics, currentMessages, t]);
  const shouldShowContextIndicator =
    Boolean(selectedConversationId) &&
    ((shouldShowContextControlsForActiveContext && !releaseDemo) ||
      Boolean(contextDiagnostics) ||
      isActiveContextCompacting);
  const runtimeAssistantActivityAnchorId = resolveAssistantActivityAnchorId(
    currentMessages,
    runtimeAssistantMessageId,
    false,
  );
  const streamingAssistantActivityMessageId =
    !activeTranscriptProgressPhase && (isBusySending || isContextOverflowRecovering)
      ? runtimeAssistantActivityAnchorId
      : null;
  const runContextDiagnosticsRefresh = useCallback(async () => {
    if (
      !selectedConversationId ||
      !shouldShowContextControlsForActiveContext ||
      contextRefreshInFlightRef.current
    ) {
      return;
    }

    contextRefreshInFlightRef.current = true;
    try {
      await refreshConversationContextDiagnostics(selectedConversationId, {
        mode: isContextStreaming ? 'live_stream' : 'full',
      });
    } finally {
      contextRefreshInFlightRef.current = false;
    }
  }, [
    isContextStreaming,
    refreshConversationContextDiagnostics,
    selectedConversationId,
    shouldShowContextControlsForActiveContext,
  ]);
  const transcriptItems = useMemo(
    () =>
      buildChatTranscriptItems(currentMessages, {
        conversationId: selectedConversationId,
        compactionEvents: activeSessionCompactionEvents,
      }),
    [
      activeSessionCompactionEvents,
      currentMessages,
      selectedConversationId,
    ]
  );

  useEffect(() => {
    if (
      !selectedConversationId ||
      !shouldShowContextControlsForActiveContext ||
      isContextStreaming ||
      wasContextStreamingRef.current
    ) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      void runContextDiagnosticsRefresh();
    }, 350);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    activeCompactionStatus?.updatedAt,
    activeCompactionStatus?.phase,
    currentMessages,
    isContextStreaming,
    runContextDiagnosticsRefresh,
    selectedConversationId,
    selectedConversationRuntime.lastError,
    selectedConversationRuntime.lastErrorDisplayTarget,
    selectedModelId,
    selectedProviderId,
    shouldShowContextControlsForActiveContext,
  ]);

  useEffect(() => {
    wasContextStreamingRef.current = isContextStreaming;
  }, [isContextStreaming]);

  useEffect(() => {
    setManualCompactionFeedback(null);
    setManualCompactionPhase('idle');
  }, [selectedConversationId]);

  const isStreaming = isContextStreaming;
  const isTranscriptActivityActive =
    isContextStreaming ||
    isPreparingSend ||
    isPersistingAssistantResponse ||
    isContextOverflowRecovering ||
    Boolean(activeTranscriptProgressPhase);

  const handleManualCompaction = useCallback(async () => {
    if (
      !selectedConversationId ||
      isManualCompacting ||
      isConversationMutationPending
    ) {
      return;
    }
    setManualCompactionPhase('analyzing');
    setManualCompactionFeedback(null);
    try {
      const result = await compactConversationNow(selectedConversationId);
      setManualCompactionFeedback(result);

      if (result.outcome === 'compacted') {
        notify.success(t('chat.manualCompaction.successTitle', 'Contexte compacté'), {
          description: t(
            'chat.manualCompaction.successDescription',
            '{{tokens}} tokens économisés. Le prochain message utilisera le checkpoint compacté.',
            { tokens: formatManualCompactionTokens(result.tokensSaved) },
          ),
        });
        await refreshConversationContextDiagnostics(selectedConversationId, {
          mode: 'full',
        });
      } else {
        notify.info(t('chat.manualCompaction.skippedTitle', 'Compactage ignoré'), {
          description: getManualCompactionSkipDescription(result.reason, result, t),
        });
      }
    } catch (error) {
      console.warn('Manual context compaction failed:', error);
      notify.error(t('chat.manualCompaction.errorTitle', 'Compactage impossible'), {
        description: toServiceError(error).message,
      });
    } finally {
      setManualCompactionPhase('idle');
    }
  }, [
    compactConversationNow,
    isConversationMutationPending,
    isManualCompacting,
    refreshConversationContextDiagnostics,
    selectedConversationId,
    t,
  ]);
  const activeQuestionnaireDraft = selectedConversationId
    ? questionnaireDraftsByConversationId[selectedConversationId]
    : undefined;
  const activeQuestionnaire = useMemo(
    () =>
      selectedConversationId
        ? resolveActiveConversationQuestionnaire(
            selectedConversationId,
            currentMessages,
            activeQuestionnaireDraft
          )
        : null,
    [activeQuestionnaireDraft, currentMessages, selectedConversationId]
  );
  const activeQuestionnaireDraftText = activeQuestionnaire
    ? activeQuestionnaire.draftTextByStepId[activeQuestionnaire.currentStep.id] ?? ''
    : '';
  const activeQuestionnaireCurrentAnswer = activeQuestionnaire
    ? activeQuestionnaire.answersByStepId[activeQuestionnaire.currentStep.id] ?? ''
    : '';
  const activeQuestionnaireSelectedChoice =
    activeQuestionnaire && activeQuestionnaireDraftText.trim().length === 0
      ? activeQuestionnaireCurrentAnswer
      : '';
  const activeQuestionnaireSubmitValue = activeQuestionnaireDraftText.trim().length > 0
    ? activeQuestionnaireDraftText
    : activeQuestionnaireCurrentAnswer;
  const activeQuestionnaireHasPreviousStep = Boolean(
    activeQuestionnaire && activeQuestionnaire.currentStepIndex > 0
  );
  const activeQuestionnaireHasNextStep = Boolean(
    activeQuestionnaire &&
      activeQuestionnaire.currentStepIndex < activeQuestionnaire.totalSteps - 1
  );

  const isConversationPending =
    (libraryMode && !libraryDraft && libraryDraftStatus === "loading") ||
    hydrationStatus === 'idle' ||
    hydrationStatus === 'hydrating' ||
    restoreStatus === 'idle' ||
    restoreStatus === 'resolving';
  const composerRuntimeError =
    selectedConversationRuntime.lastErrorDisplayTarget === 'composer' ||
    (selectedConversationRuntime.lastError &&
      !selectedConversationRuntime.lastErrorDisplayTarget)
      ? selectedConversationRuntime.lastError
      : null;
  const composerError = composerRuntimeError ?? lastError ??
    composerSubmissionErrors[composerDraftContextKey];
  const composerErrorMessage = composerError ? toServiceError(composerError).message : null;
  const missingComposerModel = composerErrorMessage === 'No available provider or model could be restored for this conversation.';
  const reportedComposerError = missingComposerModel && selectedProviderId && selectedModelId ? null : composerError;

  useEffect(() => {
    if (!reportedComposerError) return;
    const notificationKey = `chat-composer-error:${composerDraftContextKey}`;
    if (missingComposerModel) {
      notify.actionRequired(t('chat.selectModel'), {
        tone: 'error',
        notificationKey,
        description: t('chat.providerRestoreUnavailable'),
        actions: [{
          label: t('chat.modelSelector'),
          onClick: () => setOpenModelSelector('model'),
        }],
      });
    } else {
      const presentation = resolveDegradedErrorPresentation(presentServiceError(reportedComposerError, {
        fallbackBody: composerErrorMessage === 'The selected conversation has no completed text to cite.'
          ? t('chat.conversationSourceEmpty')
          : t('chat.runtimeErrorFallback'),
      }), (key, options) => String(t(key, options)));
      const options = { description: presentation.body, notificationKey };
      const details = presentation.technicalDetails?.trim();
      if (details) {
        notify.actionRequired(presentation.title, {
          ...options,
          tone: 'error',
          actions: [{
            label: t('backup.copyDiagnostics'),
            onClick: () => navigator.clipboard.writeText(details),
            dismissOnSuccess: false,
          }],
        });
      } else {
        notify.error(presentation.title, options);
      }
    }
    return () => { notify.dismiss(notificationKey); };
  }, [composerDraftContextKey, composerErrorMessage, missingComposerModel, reportedComposerError, t]);

  const promptHistory = useMemo(() => {
    return currentMessages
      .filter((message) => message.role === 'user')
      .map<PromptHistoryEntry>((message) => ({
        text: message.content.trim(),
        contextRefs: cloneContextRefs(message.context_refs),
      }))
      .filter((entry) => entry.text.length > 0);
  }, [currentMessages]);

  const resetPromptHistoryNavigation = useCallback(() => {
    pendingPromptHistoryTextRef.current = null;
    setPromptHistoryIndex(null);
    setDraftBeforeHistory(EMPTY_COMPOSER_DRAFT_SNAPSHOT);
  }, []);

  const findPromptHistoryIndexByText = useCallback((text: string): number | null => {
    for (let index = promptHistory.length - 1; index >= 0; index -= 1) {
      if (promptHistory[index]?.text === text) {
        return index;
      }
    }
    return null;
  }, [promptHistory]);

  const getComposerDraftSnapshot = useCallback((text: string): ComposerDraftSnapshot => ({
    text,
    contextRefs: cloneContextRefs(composerContextRefs),
  }), [composerContextRefs]);

  const applyComposerDraftSnapshot = useCallback((snapshot: ComposerDraftSnapshot) => {
    const currentText = composerEditorRef.current?.getTextContent() ?? inputValue;
    clearComposerContextRefs();
    if (currentText === snapshot.text) {
      pendingPromptHistoryTextRef.current = null;
      setInputValue(snapshot.text);
      snapshot.contextRefs.forEach((ref) => {
        addComposerContextRef(ref);
      });
      return;
    }
    pendingPromptHistoryTextRef.current = snapshot.text;
    setInputValue(snapshot.text);
    composerEditorRef.current?.setText(snapshot.text, snapshot.contextRefs);
    snapshot.contextRefs.forEach((ref) => {
      addComposerContextRef(ref);
    });
  }, [addComposerContextRef, clearComposerContextRefs, inputValue]);

  useLayoutEffect(() => {
    if (renderedComposerDraftContextKeyRef.current === composerDraftContextKey) return;
    const handoff = isComposerDraftHandoff(renderedComposerDraftContextKeyRef.current, composerDraftContextKey);
    renderedComposerDraftContextKeyRef.current = composerDraftContextKey;
    if (handoff) return;
    composerDraftRevisionRef.current += 1;
    goalComposerEditSessionRef.current = null;
  }, [composerDraftContextKey, isComposerDraftHandoff]);

  useEffect(() => {
    const previousContextKey = activeComposerDraftContextKeyRef.current;
    if (previousContextKey === composerDraftContextKey) return;

    if (isComposerDraftHandoff(previousContextKey, composerDraftContextKey)) {
      // Same composer and draft under the conversation's own key; nothing to reload.
      const fromConversationId = previousContextKey!.slice('conversation:'.length);
      migrateComposerDraftContext(previousContextKey!, composerDraftContextKey);
      if (pendingSentComposerDraftContextKeysRef.current.delete(previousContextKey!)) {
        pendingSentComposerDraftContextKeysRef.current.add(composerDraftContextKey);
      }
      const refs = latestComposerDraftRef.current.contextRefs;
      const reboundRefs = selectedConversationId
        ? rebindAgsdlContextRefs(refs, fromConversationId, selectedConversationId)
        : refs;
      if (reboundRefs.some((ref, index) => ref !== refs[index])) {
        replaceComposerContextRefs(reboundRefs, selectedConversationId);
      }
      activeComposerDraftContextKeyRef.current = composerDraftContextKey;
      return;
    }

    if (previousContextKey) {
      const draftToSave = composerEditSession
        ? {
            text: composerEditSession.savedDraftText,
            images: composerEditSession.savedDraftImages,
            contextRefs: composerEditSession.savedDraftContextRefs,
          }
        : goalComposerEditSession
          ? {
              text: goalComposerEditSession.savedDraftText,
              images: goalComposerEditSession.savedDraftImages,
              contextRefs: goalComposerEditSession.savedDraftContextRefs,
            }
        : latestComposerDraftRef.current;
      const hasVisibleDraft =
        draftToSave.text.length > 0 ||
        draftToSave.images.length > 0 ||
        draftToSave.contextRefs.length > 0;
      if (
        hasVisibleDraft ||
        !pendingSentComposerDraftContextKeysRef.current.has(previousContextKey)
      ) {
        if (hasVisibleDraft) {
          pendingSentComposerDraftContextKeysRef.current.delete(previousContextKey);
        }
        saveComposerDraftForContext(previousContextKey, draftToSave);
      }
    }

    const savedNextDraft = pendingSentComposerDraftContextKeysRef.current.has(
      composerDraftContextKey,
    )
      ? null
      : getComposerDraftForContext(composerDraftContextKey);
    const pendingDraft = selectedConversationId
      ? peekComposerDraft(selectedConversationId)
      : null;
    skipComposerDraftPersistenceRef.current = true;
    activeComposerDraftContextKeyRef.current = composerDraftContextKey;
    if (!previousContextKey && !savedNextDraft && pendingDraft === null) {
      return;
    }
    // One restoration owns the text. A newly prepared prompt takes precedence
    // over local text while retaining the saved images and context references.
    const nextDraft = {
      ...savedNextDraft,
      text: pendingDraft ?? savedNextDraft?.text ?? '',
      images: savedNextDraft?.images ?? [],
      contextRefs: savedNextDraft?.contextRefs ?? [],
    };
    if (pendingDraft !== null) {
      pendingSentComposerDraftContextKeysRef.current.delete(composerDraftContextKey);
      saveComposerDraftForContext(composerDraftContextKey, nextDraft);
    }
    setComposerEditSession(null);
    goalComposerEditSessionRef.current = null;
    setGoalComposerEditSession(null);
    setInputValue(nextDraft.text);
    setComposerImages([...nextDraft.images]);
    // Conversation toolbox refs hydrate asynchronously after a selection.
    // Avoid replacing them with an empty draft before that hydration finishes.
    if (savedNextDraft) {
      replaceComposerContextRefs(
        nextDraft.contextRefs,
        selectedConversationId,
      );
    }
    resetPromptHistoryNavigation();

    let cancelled = false;
    const applyText = (attemptsLeft: number) => {
      if (cancelled || renderedComposerDraftContextKeyRef.current !== composerDraftContextKey) return;
      const editor = composerEditorRef.current;
      if (editor) {
        editor.setText(nextDraft.text, nextDraft.contextRefs);
        if (pendingDraft !== null && selectedConversationId &&
            peekComposerDraft(selectedConversationId) === pendingDraft) {
          editor.focus();
          acknowledgeComposerDraft(selectedConversationId);
        }
        return;
      }
      if (attemptsLeft > 0) {
        window.setTimeout(() => applyText(attemptsLeft - 1), 50);
      }
    };
    applyText(10);
    return () => {
      cancelled = true;
    };
  }, [
    composerDraftContextKey,
    composerEditSession,
    goalComposerEditSession,
    getComposerDraftForContext,
    isComposerDraftHandoff,
    migrateComposerDraftContext,
    peekComposerDraft,
    acknowledgeComposerDraft,
    replaceComposerContextRefs,
    resetPromptHistoryNavigation,
    saveComposerDraftForContext,
    selectedConversationId,
  ]);

  useLayoutEffect(() => {
    const next = { text: inputValue, images: [...composerImages], contextRefs: cloneContextRefs(composerContextRefs) };
    if (!sameComposerSnapshot(latestComposerDraftRef.current, next)) composerDraftRevisionRef.current += 1;
    latestComposerDraftRef.current = next;
  }, [composerContextRefs, composerImages, inputValue]);

  useEffect(() => {
    if (activeComposerDraftContextKeyRef.current !== composerDraftContextKey) return;
    if (skipComposerDraftPersistenceRef.current) {
      skipComposerDraftPersistenceRef.current = false;
      return;
    }
    const timeoutId = window.setTimeout(() => {
      const hasVisibleDraft =
        inputValue.length > 0 ||
        composerImages.length > 0 ||
        composerContextRefs.length > 0;
      if (
        !hasVisibleDraft &&
        pendingSentComposerDraftContextKeysRef.current.has(composerDraftContextKey)
      ) {
        return;
      }
      if (hasVisibleDraft) {
        pendingSentComposerDraftContextKeysRef.current.delete(composerDraftContextKey);
      }
      saveComposerDraftForContext(composerDraftContextKey, {
        text: inputValue,
        images: [...composerImages],
        contextRefs: cloneContextRefs(composerContextRefs),
      });
    }, 250);
    return () => window.clearTimeout(timeoutId);
  }, [
    composerContextRefs,
    composerDraftContextKey,
    composerImages,
    inputValue,
    saveComposerDraftForContext,
  ]);

  useEffect(() => {
    const persistActiveDraft = () => {
      const contextKey = activeComposerDraftContextKeyRef.current;
      if (contextKey) {
        const draft = latestComposerDraftRef.current;
        if (
          pendingSentComposerDraftContextKeysRef.current.has(contextKey) &&
          draft.text.length === 0 &&
          draft.images.length === 0 &&
          draft.contextRefs.length === 0
        ) {
          return;
        }
        saveComposerDraftForContext(contextKey, draft);
      }
    };
    window.addEventListener('pagehide', persistActiveDraft);
    return () => window.removeEventListener('pagehide', persistActiveDraft);
  }, [saveComposerDraftForContext]);

  const streamingMessageContentLength =
    currentMessages[currentMessages.length - 1]?.content.length ?? 0;

  useEffect(() => {
    if (!isStreaming) return;
    markPerformance('chat-stream-visible-update');
  }, [isStreaming, markPerformance, streamingMessageContentLength]);

  // Get current conversation details
  const currentConversation = !isArchitectPlanSelectionMissing && selectedConversationId
    ? conversations.find((c) => c.id === selectedConversationId)
    : null;

  useEffect(() => {
    if (!selectedConversationId || !isTauriAvailable()) return;
    let active = true;
    conversationGoalProductFlow.reconcileQueuedTurns(selectedConversationId);
    void conversationGoalProductFlow.hydrate(selectedConversationId).catch((error) => {
      if (active) notify.error(t('goal.loadFailed', 'Could not load Goal'), { description: toServiceError(error).message });
    });
    return () => { active = false; };
  }, [selectedConversationId, hydrateConversationGoal, t]);

  const selectedTaskTodoState = useMemo(
    () => (selectedTask ? getPlanNodeTodoState(selectedTask) : null),
    [selectedTask]
  );
  const selectedTaskTodos =
    selectedTaskTodoState?.kind === 'stored' ? selectedTaskTodoState.todos : [];
  const canShowImplementTaskTodoDropdown =
    mode === 'Implement' &&
    selectedTask?.task_source === 'architect' &&
    selectedTaskTodos.length > 0;
  const isSelectedTaskDependencyBlocked =
    mode === 'Implement' && Boolean(selectedTask?.is_blocked);
  const selectedTaskBlockedMessage = getDependencyBlockedMessage(selectedTask, t);
  const implementTaskIdForSend =
    mode === 'Implement'
      ? selectedTask?.id ?? currentConversation?.task_id ?? null
      : null;
  const selectedTaskRequiresKickoff = Boolean(
    mode === 'Implement' &&
      selectedTask &&
      !selectedTask.draft &&
      selectedTask.task_source === 'architect'
  );
  const selectedTaskProjectIds = useMemo(() => {
    if (!selectedTask) {
      return [];
    }

    return Array.from(
      new Set(
        [
          ...(selectedTask.execution_targets?.map((target) => target.projectId) ?? []),
          ...(selectedTask.project_ids ?? []),
          selectedTask.project_id,
        ].filter((projectId): projectId is string => typeof projectId === 'string' && projectId.trim().length > 0)
      )
    );
  }, [selectedTask]);
  const projectNameById = useMemo(
    () =>
      new Map(
        [
          ...standaloneProjects,
          ...projectGroups.flatMap((group) => group.projects),
        ].map((project) => [project.id, project.name] as const)
      ),
    [projectGroups, standaloneProjects]
  );
  const projectRegistry = useMemo(
    () => ({ standaloneProjects, projectGroups }),
    [projectGroups, standaloneProjects]
  );
  const repositoryScopedProjectIds = useMemo(
    () => getRepositoryScopedProjectIds(projectRegistry, selectedGroupId, selectedProjectId),
    [projectRegistry, selectedGroupId, selectedProjectId]
  );
  const workspaceState = useMemo(
    () =>
      resolveProjectWorkspaceState({
        standaloneProjects,
        projectGroups,
        selectedGroupId,
        selectedProjectId,
      }),
    [projectGroups, selectedGroupId, selectedProjectId, standaloneProjects]
  );
  const isWorkspaceMissing = !libraryMode && isProjectWorkspaceMissing(workspaceState);
  const isModeProjectWorkspaceMissing =
    (mode === 'Architect' || mode === 'Implement') && isWorkspaceMissing;
  const selectedTaskScopedProjectIds = useMemo(() => {
    if (selectedTaskProjectIds.length === 0) {
      return [];
    }

    const scopedProjectIdSet = new Set(repositoryScopedProjectIds);
    const intersection = selectedTaskProjectIds.filter((projectId) => scopedProjectIdSet.has(projectId));
    return intersection.length > 0 ? intersection : selectedTaskProjectIds;
  }, [repositoryScopedProjectIds, selectedTaskProjectIds]);
  const selectedTaskProjectSummary = useMemo(() => {
    if (selectedTaskScopedProjectIds.length === 0) {
      return t('implement.noRepositorySelected', 'No repository');
    }

    if (selectedTaskScopedProjectIds.length === 1) {
      const scopedProjectId = selectedTaskScopedProjectIds[0]!;
      return projectNameById.get(scopedProjectId) || scopedProjectId;
    }

    return t('implement.multiProjectTask', '{{count}} repositories', {
      count: selectedTaskScopedProjectIds.length,
    });
  }, [projectNameById, selectedTaskScopedProjectIds, t]);
  const selectedTaskContextProjectSummary = useMemo(() => {
    if (selectedTaskProjectIds.length === 0) {
      return t('implement.noRepositorySelected', 'No project');
    }

    if (selectedTaskProjectIds.length === 1) {
      const projectId = selectedTaskProjectIds[0]!;
      return projectNameById.get(projectId) || projectId;
    }

    return t('implement.multiProjectTask', '{{count}} projects', {
      count: selectedTaskProjectIds.length,
    });
  }, [projectNameById, selectedTaskProjectIds, t]);
  const selectedTaskContextItems = useMemo(() => {
    if (mode !== 'Implement' || !selectedTask) {
      return [];
    }

    const planTitle = selectedTask.plan_title?.trim();
    const demoSystem = demoWorkflowJourney && selectedTask.task_source === 'standalone' && selectedTask.plan_id && !selectedTask.id.startsWith('demo-')
      ? selectedTask.description?.trim() : undefined;
    const executionTargets = selectedTask.execution_targets ?? [];
    const isDirectTask =
      selectedTask.task_kind === 'direct' ||
      (executionTargets.length > 0 &&
        executionTargets.every((target) => target.executionMode === 'direct'));
    const branchName = isDirectTask ? null : selectedTask.branch_name?.trim();
    return [
      ...(demoSystem
        ? [{ label: agsdlT('agsdl.system'), value: demoSystem }]
        : planTitle
        ? [{ label: t('implement.taskContextPlan', 'Plan'), value: planTitle }]
        : []),
      {
        label: t(
          selectedTaskProjectIds.length === 1
            ? 'implement.taskContextProject'
            : 'implement.taskContextProjects',
          selectedTaskProjectIds.length === 1 ? 'Project' : 'Projects'
        ),
        value: selectedTaskContextProjectSummary,
      },
      ...(branchName
        ? [{ label: t('implement.taskContextBranch', 'Branch'), value: branchName }]
        : []),
    ];
  }, [agsdlT, mode, selectedTask, selectedTaskContextProjectSummary, selectedTaskProjectIds.length, t]);
  const canStartImplementExecution = Boolean(
    selectedTaskRequiresKickoff &&
      selectedTask &&
      runtimeCapabilities.implementExecution &&
      !selectedTask.is_blocked &&
      selectedTask.status !== 'Completed' &&
      selectedTask.status !== 'InReview' &&
      !isConversationPending &&
      currentMessages.length === 0
  );
  const isImplementComposerInKickoffMode =
    selectedTaskRequiresKickoff && currentMessages.length === 0;
  const conflictAssistantContext = useMemo(
    () => selectedConversationId ? getConflictAssistantContext(selectedConversationId) : undefined,
    [selectedConversationId]
  );
  const hasVerifiedConflictContext = useMemo(() => isConflictAssistantContextAllowed(conflictAssistantContext, {
    mode, selectedTaskId, selectedProjectId, selectedGroupId, selectedConversationId,
    conversation: currentConversation ? {
      id: currentConversation.id, scope_mode: currentConversation.scope_mode, task_id: currentConversation.task_id,
      project_id: currentConversation.project_id, group_id: currentConversation.group_id,
    } : null,
    projects: [...standaloneProjects, ...projectGroups.flatMap(group => group.projects)],
    groups: projectGroups,
  }), [conflictAssistantContext, mode, selectedTaskId, selectedProjectId, selectedGroupId,
    selectedConversationId, currentConversation, standaloneProjects, projectGroups]);
  const isImplementTaskSelectionMissing = mode === 'Implement' && !selectedTask && !hasVerifiedConflictContext;
  const isConflictContextInvalid = Boolean(conflictAssistantContext) && !hasVerifiedConflictContext;
  const isSelectedConversationArchived = useConversationArchiveStore((state) =>
    mode === 'Chat' && selectedConversationId
      ? state.archivedConversationIds.has(selectedConversationId)
      : false
  );
  const isConversationArchiveHydrated = useConversationArchiveStore(
    (state) => state.isArchiveHydrated
  );
  const isConversationArchivePending =
    mode === 'Chat' && Boolean(selectedConversationId) && !isConversationArchiveHydrated;
  // The native admission barrier: restored, in transfer, or transferred away.
  const selectedConversationUpdatedAt = useChatStore((state) =>
    state.conversations.find((conversation) => conversation.id === state.selectedConversationId)?.updated_at);
  const copyRestoredConversation = useChatStore((state) => state.copyRestoredConversation);
  const [admission, setAdmission] = useState<{ id: string; mode: ChatAdmissionMode | null } | null>(null);
  const [isCopyingRestored, setIsCopyingRestored] = useState(false);
  useEffect(() => {
    if (mode !== 'Chat' || !selectedConversationId || !isTauriAvailable()) return;
    let active = true;
    void chatAdmissionMode(selectedConversationId).then(
      (value) => { if (active) setAdmission({ id: selectedConversationId, mode: value }); },
      () => { if (active) setAdmission({ id: selectedConversationId, mode: null }); },
    );
    return () => { active = false; };
  }, [mode, selectedConversationId, selectedConversationUpdatedAt]);
  const selectedAdmissionMode =
    mode === 'Chat' && admission?.id === selectedConversationId ? admission.mode : null;
  const isSelectedConversationHeld =
    selectedAdmissionMode === 'restore_hold' ||
    selectedAdmissionMode === 'frozen' ||
    selectedAdmissionMode === 'ceded';
  const handleCopyRestoredConversation = useCallback(async () => {
    if (!selectedConversationId || isCopyingRestored) return;
    setIsCopyingRestored(true);
    try {
      await copyRestoredConversation(selectedConversationId);
      notify.success(t('chat.restoredCopy.successTitle', 'Copy created'), {
        description: t(
          'chat.restoredCopy.successDescription',
          'The new conversation continues from this history. The original stays read-only.',
        ),
      });
    } catch (error) {
      notify.error(t('chat.restoredCopy.errorTitle', 'Copy failed'), {
        description: toServiceError(error).message,
      });
    } finally {
      setIsCopyingRestored(false);
    }
  }, [copyRestoredConversation, isCopyingRestored, selectedConversationId, t]);
  const isComposerDisabled =
    (libraryMode && (libraryDraftStatus !== "idle" || !libraryDraft || libraryDraft.archived ||
      libraryDraft.storageState === "recovery" || libraryDraft.conversationId !== selectedConversationId)) ||
    isConversationPending ||
    isModeProjectWorkspaceMissing ||
    isArchitectPlanSelectionMissing ||
    isImplementTaskSelectionMissing ||
    isConflictContextInvalid ||
    isSelectedTaskDependencyBlocked ||
    isConversationArchivePending ||
    isSelectedConversationArchived ||
    isSelectedConversationHeld ||
    isPersistingAssistantResponse ||
    hasUnsavedAssistantResponse ||
    Boolean(activeQuestionnaire) ||
    Boolean(activePendingToolApproval);
  const selectedGlobalProject = useMemo(
    () => getGlobalProjectById(projectGroups, selectedGroupId),
    [projectGroups, selectedGroupId]
  );
  const focusedProject = useMemo(
    () =>
      selectedGroupId
        ? getFocusedProjectForGroup(projectGroups, selectedGroupId, selectedProjectId)
        : selectedProjectId
          ? getProjectById(selectedProjectId) ?? null
          : null,
    [getProjectById, projectGroups, selectedGroupId, selectedProjectId]
  );
  const selectedGlobalProjectName = selectedGlobalProject?.name ?? null;
  const focusedProjectName = focusedProject?.name ?? null;
  const projectScopeLabel = useMemo(() => {
    if (selectedGlobalProjectName && focusedProjectName && selectedGlobalProjectName !== focusedProjectName) {
      return `${selectedGlobalProjectName} / ${focusedProjectName}`;
    }
    return selectedGlobalProjectName || focusedProjectName || null;
  }, [focusedProjectName, selectedGlobalProjectName]);
  const speechEnhancementContext = useMemo(() => ({
    mode,
    language: speechLanguage,
    projectName: mode === 'Implement' && selectedTask
      ? selectedTaskProjectSummary
      : projectScopeLabel,
    planName: mode === 'Architect' && activePlanContext
      ? getArchitectPlanPrimaryName(activePlanContext)
      : null,
    taskTitle: mode === 'Implement' ? selectedTask?.title ?? null : null,
    draftText: inputValue,
    recentMessages: currentMessages
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .slice(-2)
      .map((message) => ({
        role: message.role as 'user' | 'assistant',
        content: message.content,
      })),
  }), [
    activePlanContext,
    currentMessages,
    inputValue,
    mode,
    projectScopeLabel,
    selectedTask,
    selectedTaskProjectSummary,
    speechLanguage,
  ]);

  const modeHeader = useMemo(() => {
    if (libraryMode) return { icon: "compass" as const, title: t("header.architect", "Architect"), subtitle: libraryDraft?.name ?? null };
    if (mode === 'Architect') {
      return {
        icon: import.meta.env.DEV && import.meta.env.VITE_MACRO_DEMO === '1' ? 'pencil-ruler' as const : 'compass' as const,
        title: `${t('header.architect', 'Architect')} - ${projectScopeLabel || t('header.selectProject', 'Select Project')}`,
        subtitle:
          isModeProjectWorkspaceMissing
            ? null
            : activePlanContext
              ? getArchitectPlanPrimaryName(activePlanContext)
              : currentConversation?.title ||
              (focusedProjectName && focusedProjectName !== selectedGlobalProjectName
                ? focusedProjectName
                : null),
      };
    }

    if (mode === 'Implement') {
      return {
        icon: 'workflow' as const,
        title: `${t('header.operate', 'Operate')} - ${(selectedTask ? getPlanFinalizationTaskDisplayTitle(selectedTask, t) : null) || (hasVerifiedConflictContext ? currentConversation?.title : null) || t('implement.selectTaskShort', 'Select a task')}`,
        subtitle: null,
      };
    }

    return {
      icon: 'message-square' as const,
      title: currentConversation?.title || t('chat.newConversation', 'New Conversation'),
      subtitle: null,
    };
  }, [
    currentConversation?.title,
    libraryMode,
    libraryDraft?.name,
    hasVerifiedConflictContext,
    activePlanContext,
    focusedProjectName,
    isModeProjectWorkspaceMissing,
    mode,
    projectScopeLabel,
    selectedGlobalProjectName,
    selectedTask,
    t,
  ]);

  useEffect(() => {
    if (!demoWorkflowJourney) return;
    const handlePlanSelectorState = (event: Event) => {
      setArchitectPlanSelectorState(
        (event as CustomEvent<ArchitectPlanSelectorStateDetail>).detail ?? null
      );
    };
    window.addEventListener(
      ARCHITECT_PLAN_SELECTOR_STATE_EVENT,
      handlePlanSelectorState,
    );
    requestArchitectPlanSelectorState();
    return () => {
      window.removeEventListener(
        ARCHITECT_PLAN_SELECTOR_STATE_EVENT,
        handlePlanSelectorState,
      );
    };
  }, []);

  const missingArchitectPlanActionKind =
    architectPlanSelectorState?.status === 'ready' &&
    architectPlanSelectorState.planCount === 0 &&
    architectPlanSelectorState.canCreate
      ? 'create'
      : architectPlanSelectorState?.status === 'ready' &&
          architectPlanSelectorState.planCount === 0 &&
          !architectPlanSelectorState.canCreate
        ? 'configure'
        : 'select';
  const isMissingArchitectPlanActionPending =
    !architectPlanSelectorState || architectPlanSelectorState.status === 'loading';
  const isMissingArchitectPlanActionUnavailable =
    architectPlanSelectorState?.status === 'error';
  const isMissingArchitectPlanActionDisabled =
    architectPlanSelectorState?.status !== 'ready';
  const missingArchitectPlanActionLabel = isMissingArchitectPlanActionPending
    ? t('architect.planSelector.loadingShort', 'Loading')
    : isMissingArchitectPlanActionUnavailable
      ? t('architect.planSelector.unavailableShort', 'Unavailable')
    : missingArchitectPlanActionKind === 'create'
      ? t('architect.createPlanAction', 'Create a plan')
      : missingArchitectPlanActionKind === 'configure'
        ? t('architect.projectNavigator.manageProjects')
      : t('architect.selectPlanAction');
  const librarySelectionMessage = isArchitectLibraryEmpty
    ? t("project.emptyWorkspaceTitle", "Add a project to start using Macro.")
    : agsdlT("agsdl.library.chooseBlueprint");
  const missingArchitectPlanMessage = libraryMode ? librarySelectionMessage : isMissingArchitectPlanActionUnavailable
    ? t('architect.projectNavigator.loadError')
    : missingArchitectPlanActionKind === 'create'
    ? t('architect.createFirstPlanToStart')
    : missingArchitectPlanActionKind === 'configure'
      ? t('architect.configureProjectToCreatePlan')
    : architectPlanSelectorState?.status === 'ready' && architectPlanSelectorState.canSelect
      ? t('architect.selectExistingPlanToStart')
      : t('architect.selectPlanToStart');
  const handleMissingArchitectPlanAction = useCallback(() => {
    setLeftPanelOpen(true);
    window.requestAnimationFrame(() => {
      const anchor = missingArchitectPlanActionRef.current?.getBoundingClientRect();
      dispatchArchitectPlanSelectorRequest({
        action: 'primary',
        anchorRect: anchor
          ? {
              top: anchor.top,
              right: anchor.right,
              bottom: anchor.bottom,
              left: anchor.left,
              width: anchor.width,
              height: anchor.height,
            }
          : undefined,
      });
    });
  }, [setLeftPanelOpen]);

  useEffect(() => {
    setIsTaskTodoDropdownOpen(false);
  }, [selectedTask?.id, canShowImplementTaskTodoDropdown]);

  useEffect(() => {
    if (!isTaskTodoDropdownOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const root = taskTodoDropdownRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        setIsTaskTodoDropdownOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsTaskTodoDropdownOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isTaskTodoDropdownOpen]);

  const architectEmptyHint = useMemo(() => {
    if (mode !== 'Architect' || !activePlanContext) {
      return t('chat.typeMessage');
    }
    if (activePlanContext.planKind === 'release') {
      return t(
        'architect.typedPlan.releaseEmptyHint',
        'Describe what you want to ship. Macro will propose versions and repositories, then ask you to confirm.'
      );
    }
    if (activePlanContext.planKind === 'hotfix') {
      return t(
        'architect.typedPlan.hotfixEmptyHint',
        'Describe the production bug. Macro will infer the repositories, propose a hotfix slug and patch versions, then ask you to confirm.'
      );
    }
    if (activePlanContext.planKind === 'bugfix') {
      return t(
        'architect.typedPlan.bugfixEmptyHint',
        'Describe the bug. Macro will infer the repositories and propose a bugfix slug before asking you to confirm.'
      );
    }
    return t('chat.typeMessage');
  }, [activePlanContext, mode, t]);

  const privateCall = useSyncExternalStore(chatPrivateCallCard.subscribe, chatPrivateCallCard.getState);
  const activePrivateCall = mode === 'Chat' && !isSelectedConversationArchived && privateCall?.conversationId === selectedConversationId
    ? privateCall : null;
  // Scroll magnetism: auto-scroll while assistant work can append visible status rows.
  const { scrollContainerRef, separatorState } = useScrollMagnet(
    isTranscriptActivityActive,
    [transcriptItems, activePrivateCall],
  );
  const disableVirtualizerScrollAdjustment = useCallback(() => false, []);
  const {
    virtualItems: virtualMessageItems,
    totalSize: virtualMessageTotalSize,
    measureElement: measureMessageElement,
    scrollToIndex: scrollToMessageIndex,
  } = useVirtualMessages(transcriptItems, {
    parentRef: scrollContainerRef,
    getItemKey: (item) => item.key,
    estimateSize: 220,
    overscan: isTranscriptActivityActive ? 10 : 6,
    dynamicHeight: true,
    gap: CHAT_TRANSCRIPT_ITEM_GAP,
    shouldAdjustScrollPositionOnItemSizeChange:
      separatorState === 'detached'
        ? disableVirtualizerScrollAdjustment
        : undefined,
  });
  const messageIndexById = useMemo(
    () => buildTranscriptMessageIndex(transcriptItems),
    [transcriptItems]
  );
  const bootstrapWindow = useMemo(
    () => virtualMessageItems.length > 0 ? null : buildTranscriptBootstrapWindow(
      transcriptItems,
      (item) => item.kind === 'message' ? 220 : CHAT_COMPACTION_ROW_ESTIMATED_SIZE,
      CHAT_TRANSCRIPT_ITEM_GAP,
    ),
    [transcriptItems, virtualMessageItems.length]
  );
  const transcriptGapAdjustments = useMemo(() => {
    let total = 0;
    const beforeRow: number[] = [];
    const afterRow: number[] = [];
    for (const [index, item] of transcriptItems.entries()) {
      const previousItem = transcriptItems[index - 1];
      const hasNext = index < transcriptItems.length - 1;
      const isCompactionItem = item.kind !== 'message';
      const isArchitectActionItem = item.kind === 'message' &&
        item.message.role === 'user' &&
        Boolean(resolveArchitectButtonActionFromContent(item.message.content, t));
      if (isCompactionItem && previousItem?.kind === 'message' &&
          previousItem.message.role === 'assistant') {
        total += CHAT_COMPACTION_AFTER_ASSISTANT_GAP_REDUCTION;
      }
      if (isArchitectActionItem && previousItem) {
        total += CHAT_ARCHITECT_ACTION_ITEM_GAP_REDUCTION;
      }
      const before = total;
      if (isCompactionItem && hasNext) total += CHAT_TRANSCRIPT_ITEM_GAP;
      if (isArchitectActionItem && hasNext) total += CHAT_ARCHITECT_ACTION_ITEM_GAP_REDUCTION;
      beforeRow.push(before);
      afterRow.push(total);
    }
    return { beforeRow, afterRow, total };
  }, [t, transcriptItems]);
  const renderedMessageItems = useMemo(
    () => {
      const sourceItems = bootstrapWindow?.rows ?? virtualMessageItems;
      // Virtualizer offsets already select the visible window. Preserve its local
      // spacing correction; the bootstrap tail instead starts in the full transcript.
      const firstIndex = sourceItems[0]?.index ?? 0;
      const precedingAdjustment = !bootstrapWindow && firstIndex > 0
        ? transcriptGapAdjustments.afterRow[firstIndex - 1]
        : 0;
      return sourceItems.map((item) => ({
        ...item,
        start: item.start - transcriptGapAdjustments.beforeRow[item.index] + precedingAdjustment,
      }));
    },
    [virtualMessageItems, bootstrapWindow, transcriptGapAdjustments]
  );
  const renderedMessageTotalSize = Math.max(
    0,
    (bootstrapWindow?.totalSize ?? virtualMessageTotalSize) - transcriptGapAdjustments.total,
  );

  const previousConversationIdRef = useRef<string | null>(null);
  const pendingConversationJumpRef = useRef<string | null>(null);
  const executionKickoffByConversationRef = useRef<Record<string, boolean>>({});
  const startingExecutionRef = useRef(false);

  useEffect(() => {
    if (selectedConversationId && selectedConversationId !== previousConversationIdRef.current) {
      pendingConversationJumpRef.current = selectedConversationId;
    }
    previousConversationIdRef.current = selectedConversationId;
  }, [selectedConversationId]);

  useEffect(() => {
    const pendingConversationId = pendingConversationJumpRef.current;
    if (!pendingConversationId || pendingConversationId !== selectedConversationId) return;

    const jumpToBottom = () => {
      const container = scrollContainerRef.current;
      if (!container) return;
      if (transcriptItems.length > 0) {
        scrollToMessageIndex(transcriptItems.length - 1, { align: 'end' });
      }
      container.scrollTo({ top: container.scrollHeight, behavior: 'auto' });
    };

    requestAnimationFrame(() => {
      jumpToBottom();
      requestAnimationFrame(() => {
        jumpToBottom();
        pendingConversationJumpRef.current = null;
      });
    });
  }, [transcriptItems.length, scrollContainerRef, scrollToMessageIndex, selectedConversationId]);

  const attachmentContextChanged = useCallback(() => new Error(t(
    'chat.contextToolbox.importContextChanged', 'Conversation changed. No files were added; select them again.',
  )), [t]);

  const ensureConversation = useCallback(async (requireCurrentSelection = false): Promise<string | null> => {
    if (mode === 'Architect' && isWorkspaceMissing) return null;
    if (isArchitectPlanSelectionMissing) return null;
    if (selectedConversationId) return selectedConversationId;
    let superseded = false;
    const ensured = await ensureConversationForCurrentMode(undefined, undefined,
      requireCurrentSelection ? () => { superseded = true; } : undefined);
    if (superseded) throw attachmentContextChanged();
    if (ensured) return ensured;
    if (mode === 'Architect' || mode === 'Implement') return null;
    if (requireCurrentSelection) {
      const before = useChatStore.getState();
      if (before.selectedConversationId || useAppStore.getState().mode !== mode) throw attachmentContextChanged();
      const conversation = await createConversation(t('chat.newConversation', 'New Conversation'), null, null,
        undefined, { selectConversation: false });
      const current = useChatStore.getState();
      if (current.selectionRequestId !== before.selectionRequestId || current.selectedConversationId ||
          useAppStore.getState().mode !== mode || !await current.selectConversation(conversation.id)) {
        throw attachmentContextChanged();
      }
      return conversation.id;
    }
    const conversation = await createConversation(t('chat.newConversation', 'New Conversation'), null, null);
    return conversation.id;
  }, [
    attachmentContextChanged,
    createConversation,
    ensureConversationForCurrentMode,
    mode,
    selectedConversationId,
    isArchitectPlanSelectionMissing,
    isWorkspaceMissing,
    t,
  ]);

  const handleStartExecution = useCallback(async (params?: {
    notesOverride?: string;
    goalObjective?: string;
  }): Promise<boolean> => {
    if (!runtimeCapabilities.implementExecution) return false;
    if (
      mode !== 'Implement' ||
      !selectedTask ||
      isConversationMutationPending ||
      isConversationPending
    ) return false;
    if (!selectedTaskRequiresKickoff) return false;
    if (selectedTask.draft) return false;
    if (!selectedProviderId || !selectedModelId) return false;
    if (startingExecutionRef.current) return false;

    const kickoffSnapshot = captureComposerSnapshot(latestComposerDraftRef.current);
    if (hasMultipleAgsdlContexts(kickoffSnapshot.contextRefs)) {
      notify.warning(agsdlT("agsdl.multipleChatSelections"));
      return false;
    }
    if (getAgsdlContext(kickoffSnapshot.contextRefs)) {
      notify.warning(agsdlT("agsdl.staleChatSelection"));
      return false;
    }
    startingExecutionRef.current = true;
    let conversationId: string | null = null;
    let activatedGoal: Awaited<ReturnType<typeof conversationGoalProductFlow.activate>> | null = null;

    try {
      conversationId = await ensureConversation();
      if (!conversationId) return false;
      if (executionKickoffByConversationRef.current[conversationId]) return false;

      executionKickoffByConversationRef.current[conversationId] = true;

      if (selectedTask.status === 'Pending' || selectedTask.status === 'Failed' || selectedTask.status === 'AwaitingResponse') {
        await startTask(selectedTask.id);
        const latestTask = useTaskStore.getState().getTaskById(selectedTask.id);
        if (!latestTask || latestTask.is_blocked || latestTask.status === 'Failed') {
          delete executionKickoffByConversationRef.current[conversationId];
          return false;
        }
      }

      if (params?.goalObjective) {
        if (!useChatStore.getState().conversations.find((item) => item.id === conversationId)?.project_id) {
          throw new Error('Goal requires a conversation attached to a project.');
        }
        activatedGoal = await conversationGoalProductFlow.activate(conversationId, params.goalObjective,
          selectedProviderId, selectedModelId, selectedReasoningEffort);
      }

      const content = buildImplementKickoffPrompt({
        title: selectedTask.title,
        description: selectedTask.description,
        projectScope: selectedTaskProjectSummary,
        branchName: selectedTask.branch_name,
        dependencies: selectedTask.dependencies,
        estimatedChanges: selectedTask.estimated_changes,
        notes: params?.notesOverride ?? kickoffSnapshot.text,
      });
      const sentDraft: SavedComposerDraft = {
        savedDraftText: kickoffSnapshot.text,
        savedDraftImages: kickoffSnapshot.images,
        savedDraftContextRefs: kickoffSnapshot.contextRefs,
      };
      saveComposerDraftForContext(composerDraftContextKey, {
        text: sentDraft.savedDraftText,
        images: sentDraft.savedDraftImages,
        contextRefs: sentDraft.savedDraftContextRefs,
      });
      migrateComposerDraftContext(
        composerDraftContextKey,
        `conversation:${conversationId}`,
      );

      const result = await sendMessage({
        conversationId,
        content,
        taskId: selectedTask.id,
        images: kickoffSnapshot.images,
        contextRefs: persistableContextRefs(kickoffSnapshot.contextRefs) ?? [],
      });
      if (activatedGoal) {
        if (result.status === 'sent' && result.assistantMessageId) {
          const goal = await conversationGoalProductFlow.status(conversationId, 'executor_running', null, activatedGoal);
          if (goal) conversationGoalProductFlow.track(conversationId, result.turnId, result.assistantMessageId, goal.goalId);
        } else await conversationGoalProductFlow.status(conversationId, 'paused', null, activatedGoal);
      }
      if (result.status !== 'sent') {
        delete executionKickoffByConversationRef.current[conversationId];
        return false;
      }

      const conversationDraftKey = `conversation:${conversationId}`;
      const activeDraftContext = activeComposerDraftContextKeyRef.current;
      const activeDraftTargetsSentConversation =
        activeDraftContext === composerDraftContextKey ||
        activeDraftContext === conversationDraftKey;
      const latestDraft = latestComposerDraftRef.current;
      const visibleDraftWasReplaced =
        activeDraftTargetsSentConversation &&
        !isComposerDraftEmpty(latestDraft) &&
        !composerDraftMatchesSavedDraft(latestDraft, sentDraft);
      const storedDraft =
        getComposerDraftForContext(conversationDraftKey) ??
        getComposerDraftForContext(composerDraftContextKey);
      const storedDraftWasReplaced =
        storedDraft !== null && !composerDraftMatchesSavedDraft(storedDraft, sentDraft);

      if (visibleDraftWasReplaced) {
        saveComposerDraftForContext(activeDraftContext, latestDraft);
      } else if (!storedDraftWasReplaced) {
        clearComposerDraftForContext(composerDraftContextKey);
        clearComposerDraftForContext(conversationDraftKey);
      }
      if (activeDraftTargetsSentConversation && !visibleDraftWasReplaced) {
        composerEditorRef.current?.clear();
        clearComposerContextRefs();
        setComposerImages([]);
        setInputValue('');
        latestComposerDraftRef.current = { text: '', images: [], contextRefs: [] };
        resetPromptHistoryNavigation();
      }
      return true;
    } catch (error) {
      if (conversationId) {
        delete executionKickoffByConversationRef.current[conversationId];
        if (activatedGoal) {
          await conversationGoalProductFlow.status(conversationId, 'error', toServiceError(error).message, activatedGoal);
        }
      }
      throw error;
    } finally {
      startingExecutionRef.current = false;
    }
  }, [
    agsdlT,
    ensureConversation,
    clearComposerDraftForContext,
    clearComposerContextRefs,
    composerDraftContextKey,
    getComposerDraftForContext,
    isConversationPending,
    isConversationMutationPending,
    mode,
    migrateComposerDraftContext,
    selectedModelId,
    selectedProviderId,
    selectedReasoningEffort,
    selectedTask,
    selectedTaskProjectSummary,
    selectedTaskRequiresKickoff,
    sendMessage,
    saveComposerDraftForContext,
    setComposerImages,
    startTask,
    resetPromptHistoryNavigation,
    runtimeCapabilities.implementExecution,
  ]);

  const readClipboardImage = (file: File): Promise<{ dataUrl: string; width?: number; height?: number }> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl) {
          reject(new Error('Failed to parse pasted image'));
          return;
        }

        const img = new Image();
        img.onload = () => {
          resolve({ dataUrl, width: img.width, height: img.height });
        };
        img.onerror = () => reject(new Error('Invalid image content'));
        img.src = dataUrl;
      };
      reader.onerror = () => reject(reader.error || new Error('Failed to read pasted image'));
      reader.readAsDataURL(file);
    });
  };

  const appendPastedImages = async (files: File[], targetContextKey?: string) => {
    const nextImages: MessageImageAttachment[] = [];
    const originalContextKey = renderedComposerDraftContextKeyRef.current;
    let releaseImport: (() => void) | undefined;
    try {
      releaseImport = acquireAttachmentImport();
      await validateImageAttachments(files, composerImages.length, composerImages.reduce(
        (sum, image) => sum + imageDataUrlByteLength(image.dataUrl), 0,
      ));
      for (const file of files) {
        const parsed = await readClipboardImage(file);
        nextImages.push({
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          mimeType: file.type || 'image/png',
          dataUrl: parsed.dataUrl,
          width: parsed.width,
          height: parsed.height,
          createdAt: new Date().toISOString(),
        });
      }

      if (originalContextKey !== renderedComposerDraftContextKeyRef.current && targetContextKey !== renderedComposerDraftContextKeyRef.current) {
        throw new Error('Composer changed during image import');
      }
      if (nextImages.length > 0) {
        setComposerImages((prev) => [...prev, ...nextImages]);
      }
    } catch (error) {
      notify.error(t('chat.imageImportFailed', 'No images added. Use valid PNG, JPEG, GIF or WebP images, up to 2 MB each, 8 MB total and 10 images.'), {
        description: error instanceof ConversationAttachmentError && error.code === 'import_busy'
          ? t('chat.contextToolbox.importBusy', 'An attachment import is already in progress. Try again when it finishes.')
          : error instanceof ConversationAttachmentError ? error.fileName : undefined,
      });
    } finally {
      releaseImport?.();
    }
  };

  const handleComposerPaste = async (event: React.ClipboardEvent<HTMLElement>) => {
    if (isComposerDisabled || isSpeechEnhancing || attachmentImportInFlightRef.current) return;
    const files = consumeComposerImagePaste(event);
    if (files.length === 0) return;
    attachmentImportInFlightRef.current = true;
    setIsAttachingFiles(true);
    try {
      await appendPastedImages(files);
    } finally {
      attachmentImportInFlightRef.current = false;
      setIsAttachingFiles(false);
    }
  };

  const handleAttachConversationFiles = useCallback(async (
    files: FileList | readonly File[],
  ): Promise<string | null> => {
    if (files.length === 0) return null;
    let releaseImport: (() => void) | undefined;
    const originalContextKey = renderedComposerDraftContextKeyRef.current;
    try {
      releaseImport = acquireAttachmentImport();
      const prepared = await prepareConversationAttachments(files, {
        existingBytes: composerFileCitations.reduce(
          (total, citation) => total + (citation.sizeBytes ?? 0),
          0,
        ),
        existingCount: composerFileCitations.length,
      });
      if (originalContextKey !== renderedComposerDraftContextKeyRef.current) {
        throw attachmentContextChanged();
      }
      const draftBeforeCreation = latestComposerDraftRef.current;
      if (!selectedConversationId) {
        saveComposerDraftForContext(originalContextKey, draftBeforeCreation);
      }
      const conversationId = await ensureConversation(true);
      if (!conversationId) {
        throw new Error(t('chat.contextToolbox.conversationRequired', 'Select a task or plan before attaching files.'));
      }
      const targetContextKey = `conversation:${conversationId}`;
      if (useAppStore.getState().mode !== mode || useChatStore.getState().selectedConversationId !== conversationId) {
        throw attachmentContextChanged();
      }
      if (!selectedConversationId) {
        migrateComposerDraftContext(originalContextKey, targetContextKey);
        // Selection can render before ensureConversation resolves. Restore the
        // migrated snapshot only if this is still the newly created conversation.
        if (renderedComposerDraftContextKeyRef.current === originalContextKey || renderedComposerDraftContextKeyRef.current === targetContextKey) {
          setInputValue(draftBeforeCreation.text);
          setComposerImages([...draftBeforeCreation.images]);
          composerEditorRef.current?.setText(draftBeforeCreation.text, draftBeforeCreation.contextRefs);
          clearComposerContextRefs();
          draftBeforeCreation.contextRefs.forEach(addComposerContextRef);
        }
      }
      await persistConversationAttachments(prepared, conversationId, addCitationAndPersist);
      return targetContextKey;
    } catch (error) {
      console.error('Failed to attach composer files:', error);
      const attachmentError = error instanceof ConversationAttachmentError ? error : null;
      const description = attachmentError?.code === 'import_busy'
        ? t('chat.contextToolbox.importBusy', 'An attachment import is already in progress. Try again when it finishes.')
        : error instanceof AttachmentPersistenceError
        ? t('chat.contextToolbox.persistenceFailed', 'Saved: {{saved}}. Could not save {{file}}; remaining files were not added.', {
            saved: error.savedNames.join(', ') || '0', file: error.failedName,
          })
        : attachmentError?.code === 'unsupported_type'
        ? t(
            'chat.contextToolbox.supportedTextFileTypes',
            'Only UTF-8 text and code files are supported: {{formats}}.',
            { formats: CONVERSATION_ATTACHMENT_EXTENSIONS.map((extension) => `.${extension}`).join(', ') },
          )
        : attachmentError?.code === 'file_too_large'
          ? t(
              'chat.contextToolbox.fileTooLarge',
              '{{file}} exceeds the {{limit}} MB per-file limit.',
              {
                file: attachmentError.fileName ?? '',
                limit: MAX_CONVERSATION_ATTACHMENT_FILE_BYTES / 1024 / 1024,
              },
            )
          : attachmentError?.code === 'total_too_large'
            ? t(
                'chat.contextToolbox.totalTooLarge',
                'Attachments exceed the cumulative {{limit}} MB limit.',
                { limit: MAX_CONVERSATION_ATTACHMENT_TOTAL_BYTES / 1024 / 1024 },
              )
            : attachmentError?.code === 'too_many_files'
              ? t(
                  'chat.contextToolbox.tooManyFiles',
                  'A conversation can contain at most {{limit}} attached files.',
                  { limit: MAX_CONVERSATION_ATTACHMENT_FILES },
                )
              : attachmentError?.code === 'binary_content'
                ? t(
                    'chat.contextToolbox.binaryFileRejected',
                    '{{file}} contains binary or invalid UTF-8 data.',
                    { file: attachmentError.fileName ?? '' },
                  )
                : error instanceof Error ? error.message : undefined;
      notify.error(t('chat.contextToolbox.fileReadFailedTitle', 'Could not attach files'), {
        description,
      });
      return null;
    } finally {
      releaseImport?.();
    }
  }, [
    addCitationAndPersist,
    attachmentContextChanged,
    composerFileCitations,
    ensureConversation,
    mode,
    selectedConversationId,
    saveComposerDraftForContext,
    migrateComposerDraftContext,
    clearComposerContextRefs,
    addComposerContextRef,
    t,
  ]);

  const addComposerFiles = async (files: readonly File[]) => {
    if (isComposerDisabled || isSpeechEnhancing || attachmentImportInFlightRef.current || composerEditSession || goalComposerEditSession) return;
    const originalContextKey = renderedComposerDraftContextKeyRef.current;
    attachmentImportInFlightRef.current = true;
    setIsAttachingFiles(true);
    try {
      const imageFiles = files.filter((file) => file.type.startsWith('image/'));
      const textFiles = files.filter((file) => !file.type.startsWith('image/'));
      const targetContextKey = textFiles.length === 0 ? originalContextKey : await handleAttachConversationFiles(textFiles);
      if (targetContextKey && imageFiles.length > 0) {
        if (originalContextKey === renderedComposerDraftContextKeyRef.current || targetContextKey === renderedComposerDraftContextKeyRef.current) {
          await appendPastedImages(imageFiles, targetContextKey);
        } else {
          notify.error(t('chat.imageImportContextChanged', 'Conversation changed. Images were not added; select them again.'));
        }
      }
    } finally {
      attachmentImportInFlightRef.current = false;
      setIsAttachingFiles(false);
      if (composerFileInputRef.current) composerFileInputRef.current.value = '';
    }
  };

  const handleComposerDrop = async (event: React.DragEvent<HTMLElement>) => {
    const droppedFiles = Array.from(event.dataTransfer.files);
    if (droppedFiles.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    await addComposerFiles(droppedFiles);
  };

  const removeComposerImage = (imageId: string) => {
    clearComposerSubmissionError(composerDraftContextKey);
    if (composerError) {
      clearConversationRuntimeError(selectedConversationId ?? '');
      clearLastError();
    }
    setComposerImages((prev) => prev.filter((image) => image.id !== imageId));
  };

  const preventImageMouseDown = useMessageAction((event: React.MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  });

  const openImagePreview = useMessageAction((
    event: React.MouseEvent<HTMLElement>,
    image: MessageImageAttachment
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const release = retainArchiveImages([image]);
    previewOwners.current.add(release);
    setPreviewImage({ image, release });
  });

  const applySavedComposerDraft = useCallback((session: SavedComposerDraft) => {
    setComposerImages(session.savedDraftImages);
    setInputValue(session.savedDraftText);
    clearComposerContextRefs();
    composerEditorRef.current?.setText(
      session.savedDraftText,
      session.savedDraftContextRefs,
    );
    session.savedDraftContextRefs.forEach((ref) => {
      addComposerContextRef(ref);
    });
  }, [addComposerContextRef, clearComposerContextRefs]);

  const restoreComposerDraft = useCallback((session: ComposerEditSession) => {
    setComposerEditSession(null);
    applySavedComposerDraft(session);
  }, [applySavedComposerDraft]);

  const restoreGoalComposerDraft = useCallback((session: GoalComposerEditSession) => {
    if (goalComposerEditSessionRef.current !== session) return;
    goalComposerEditSessionRef.current = null;
    setGoalComposerEditSession(null);
    applySavedComposerDraft(session);
  }, [applySavedComposerDraft]);


  const sendComposerMessage = async (
    textOverride?: string,
    activeBehaviorOverride?: 'steer' | 'queue',
  ) => {
    if (isComposerDisabled || activeQuestionnaire || attachmentImportInFlightRef.current) return;
    if (activeTurnSubmissionInFlightRef.current || runtimeCaptureInFlightRef.current) return;
    if (isArchitectPlanSelectionMissing) return;
    if (mode === 'Architect' && isWorkspaceMissing) return;
    const transaction = createComposerTransaction({
      contextKey: composerDraftContextKey,
      revision: composerDraftRevisionRef.current,
      draft: {
        text: textOverride ?? composerEditorRef.current?.getTextContent() ?? '',
        images: composerImages,
        contextRefs: composerContextRefs,
      },
    });
    const snapshot = transaction.snapshot;
    const text = snapshot.text.trim();
    const currentComposerState = () => ({
      contextKey: activeComposerDraftContextKeyRef.current,
      revision: composerDraftRevisionRef.current,
      draft: latestComposerDraftRef.current,
    });
    const ownsUnchangedComposer = () => transaction.canClear(currentComposerState());
    const capturedRefs = persistableContextRefs(snapshot.contextRefs);
    if (hasMultipleAgsdlContexts(snapshot.contextRefs)) {
      notify.warning(agsdlT("agsdl.multipleChatSelections"));
      return;
    }
    const draftAgsdlContext = getAgsdlContext(snapshot.contextRefs);
    // A selection attached before the plan's conversation existed belongs to the created one.
    const agsdlContext = draftAgsdlContext && selectedConversationId &&
      draftAgsdlContext.contextKind !== 'runtime' &&
      draftAgsdlContext.conversationId !== selectedConversationId &&
      resolveComposerDraftConversationId(draftAgsdlContext.conversationId) === resolveComposerDraftConversationId(selectedConversationId)
      ? { ...draftAgsdlContext, conversationId: selectedConversationId }
      : draftAgsdlContext;

    if (agsdlContext && (mode !== 'Architect' || agsdlContext.conversationId !== selectedConversationId || (libraryMode ? agsdlContext.blueprintId !== libraryDraft?.id : agsdlContext.planId !== activeArchitectPlanId || agsdlContext.branchName !== activePlanContext?.targetBranch) || !isAgsdlChatContextCurrent(agsdlContext))) {
      notify.warning(agsdlT("agsdl.staleChatSelection"));
      return;
    }
    let runtimeCapture: Awaited<ReturnType<typeof captureAgsdlChatContext>>;
    try {
      runtimeCaptureInFlightRef.current = agsdlContext?.contextKind === "runtime";
      runtimeCapture = agsdlContext?.contextKind === "runtime" ? await captureAgsdlChatContext(agsdlContext, selectedConversationId, ownsUnchangedComposer,
        composerEditSession ? currentMessages.find(message => message.id === composerEditSession.messageId)?.hidden_context : undefined) : undefined;
      if (agsdlContext?.contextKind === 'runtime' && !ownsUnchangedComposer()) return;
    } catch (error) {
      notify.error(agsdlT("agsdl.staleChatSelection"), { description: toServiceError(error).message });
      return;
    } finally { runtimeCaptureInFlightRef.current = false; }
    if (isBusySending) {
      if (!selectedConversationId || !text) return;
      activeTurnSubmissionInFlightRef.current = true;
      const submittedConversationId = selectedConversationId;
      const submittedContextKey = composerDraftContextKey;
      const submittedDraft: SavedComposerDraft = {
        savedDraftText: textOverride ?? composerEditorRef.current?.getTextContent() ?? inputValue,
        savedDraftImages: [...composerImages],
        savedDraftContextRefs: cloneContextRefs(composerContextRefs),
      };
      const submittedDraftContextKeys = [
        ...new Set([
          submittedContextKey,
          `conversation:${submittedConversationId}`,
        ]),
      ];
      const queueGoal = useConversationGoalStore.getState().goalsByConversationId[submittedConversationId];
      const queueForGoal = (activeBehaviorOverride ?? activeTurnSendBehavior) === 'queue' &&
        queueGoal && !['paused', 'error', 'achieved'].includes(queueGoal.status);
      let goalTurnReserved = false;
      try {
        if (queueForGoal) {
          await conversationGoalProductFlow.reserveUserTurn(submittedConversationId);
          goalTurnReserved = true;
        }
        if (agsdlContext?.contextKind === "runtime" && !ownsUnchangedComposer()) return;
        const internalAgentProfile = getConflictAssistantInternalAgentProfile(
          submittedConversationId,
        );
        const submission = await submitDuringActiveTurn(
          {
            conversationId: submittedConversationId,
            content: text,
            hiddenContext: serializeAgsdlChatContext(agsdlContext, runtimeCapture),
            contextRefs: capturedRefs ?? [],
            taskId: implementTaskIdForSend,
            images: snapshot.images,
            composerContextRefs: submittedDraft.savedDraftContextRefs,
            ...(internalAgentProfile ? { internalAgentProfile } : {}),
          },
          activeBehaviorOverride ?? activeTurnSendBehavior,
        );
        if (submission === 'queued' && queueForGoal) {
          conversationGoalProductFlow.reconcileQueuedTurns(submittedConversationId);
        }
        if (internalAgentProfile) {
          clearConflictAssistantInternalAgentProfile(submittedConversationId);
        }
        submittedDraftContextKeys.forEach((contextKey) => {
          const storedDraft = getComposerDraftForContext(contextKey);
          if (storedDraft && composerDraftMatchesSavedDraft(storedDraft, submittedDraft)) {
            clearComposerDraftForContext(contextKey);
          }
        });
        const composerStillContainsSubmittedDraft =
          activeComposerDraftContextKeyRef.current === submittedContextKey &&
          composerDraftMatchesSavedDraft(latestComposerDraftRef.current, submittedDraft);
        if (composerStillContainsSubmittedDraft) {
          // The saved draft may lag behind the editor's 250 ms persistence timer.
          // Acceptance consumes this context even when storage still holds an older edit.
          clearComposerDraftForContext(submittedContextKey);
          composerEditorRef.current?.clear();
          clearComposerContextRefs();
          setComposerImages([]);
          setInputValue('');
          latestComposerDraftRef.current = {
            text: '',
            images: [],
            contextRefs: [],
          };
          resetPromptHistoryNavigation();
        }
      } catch (error) {
        notify.error(t('chat.activeTurnSendFailed', 'Message not sent'), {
          description: toServiceError(error).message,
        });
      } finally {
        if (goalTurnReserved) conversationGoalProductFlow.releaseUserTurn(submittedConversationId);
        activeTurnSubmissionInFlightRef.current = false;
      }
      return;
    }
    if (composerEditSession) {
      if (!text || isBusySending) return;
      clearComposerSubmissionError(composerDraftContextKey);
      try {
        await requestReplay({
          kind: 'edit',
          messageId: composerEditSession.messageId,
          content: text,
          images: snapshot.images,
          contextRefs: capturedRefs ?? [],
          hiddenContext: replaceAgsdlChatContext(currentMessages.find(message => message.id === composerEditSession.messageId)?.hidden_context, agsdlContext, runtimeCapture),
          providerInputItems: currentMessages.find(message => message.id === composerEditSession.messageId)?.provider_input_items,
          replaceStructuredFields: true,
        });
      } catch (error) {
        const submissionError = toServiceError(error);
        setComposerSubmissionErrors(current => ({ ...current, [composerDraftContextKey]: submissionError }));
      }
      return;
    }
    const goalCommand = parseConversationGoalCommand(text);
    if (goalCommand?.kind === 'missing_objective') {
      notify.warning(t('goal.commandMissingObjectiveTitle', 'Goal needs an objective'), {
        description: t(
          'goal.commandMissingObjectiveDescription',
          'Write /goal followed by the outcome you want the agent to reach.',
        ),
      });
      return;
    }
    if (isImplementComposerInKickoffMode) {
      if (isBusySending) return;
      try {
        const goalObjective = goalCommand?.kind === 'activate'
          ? goalCommand.objective
          : undefined;
        await handleStartExecution({
          notesOverride: goalObjective ?? text,
          goalObjective,
        });
      } catch {
        // Keep the draft intact. The visible error feedback comes from the chat store.
      }
      return;
    }
    if ((!text && composerImages.length === 0 && composerContextRefs.length === 0) || isBusySending) return;
    clearComposerSubmissionError(composerDraftContextKey);
    if (!goalComposerEditSession) {
      saveComposerDraftForContext(composerDraftContextKey, {
        text,
        images: [...composerImages],
        contextRefs: cloneContextRefs(composerContextRefs),
      });
    }
    const conversationId = await ensureConversation();
    if (!conversationId) return;
    if (agsdlContext && (mode !== 'Architect' || agsdlContext.conversationId !== selectedConversationId || (libraryMode ? agsdlContext.blueprintId !== libraryDraft?.id : agsdlContext.planId !== activeArchitectPlanId || agsdlContext.branchName !== activePlanContext?.targetBranch) || !isAgsdlChatContextCurrent(agsdlContext))) {
      notify.warning(agsdlT("agsdl.staleChatSelection"));
      return;
    }
    if (agsdlContext?.contextKind === 'runtime' && (conversationId !== agsdlContext.conversationId || !ownsUnchangedComposer())) return;
    const conversationDraftKey = `conversation:${resolveComposerDraftConversationId(conversationId)}`;
    migrateComposerDraftContext(composerDraftContextKey, conversationDraftKey);
    const content = goalCommand?.kind === 'activate' ? goalCommand.objective : text;
    const imagesForMessage = snapshot.images;
    const internalAgentProfile =
      getConflictAssistantInternalAgentProfile(conversationId);
    let trackedGoal: import('../../types').ConversationGoalRecord | null = null;
    let pendingGoalEdit: import('../../types').ConversationGoalRecord | null = null;
    let userTurnReserved = false;

    if (goalCommand?.kind === 'activate') {
      if (!useChatStore.getState().conversations.find((item) => item.id === conversationId)?.project_id) {
        notify.warning(t('goal.projectRequired', 'Goal requires a project conversation'));
        return;
      }
      try {
        const previous = await conversationGoalProductFlow.loadCurrent(conversationId);
        if (goalComposerEditSession && previous?.goalId !== goalComposerEditSession.goalId) return;
        if (goalComposerEditSession && previous) pendingGoalEdit = previous;
        else trackedGoal = await conversationGoalProductFlow.activate(conversationId, goalCommand.objective,
          selectedProviderId, selectedModelId, selectedReasoningEffort, previous ?? undefined);
      } catch (error) {
        notify.error(t('goal.saveFailed', 'Could not save Goal'), { description: toServiceError(error).message });
        return;
      }
    } else {
      const currentGoal = useConversationGoalStore.getState()
        .goalsByConversationId[conversationId];
      if (
        currentGoal &&
        currentGoal.status !== 'paused' &&
        currentGoal.status !== 'achieved' &&
        currentGoal.status !== 'error'
      ) {
        trackedGoal = currentGoal;
      }
    }

    const sentDraft: SavedComposerDraft = {
      savedDraftText: text,
      savedDraftImages: imagesForMessage,
      savedDraftContextRefs: snapshot.contextRefs,
    };
    const clearsComposerImmediately = !goalComposerEditSession && ownsUnchangedComposer();
    const pendingDraftContextKeys = [composerDraftContextKey, conversationDraftKey];
    // A first Architect send can move its draft to the created conversation while it runs.
    const sentConversationDraftKey = () => `conversation:${resolveComposerDraftConversationId(conversationId)}`;
    const finishPendingDraft = (confirmed: boolean) => {
      const draftKey = sentConversationDraftKey();
      [...pendingDraftContextKeys, draftKey].forEach((contextKey) => {
        pendingSentComposerDraftContextKeysRef.current.delete(contextKey);
      });
      const activeDraftContext = activeComposerDraftContextKeyRef.current;
      const latestDraft = latestComposerDraftRef.current;
      if (
        (activeDraftContext === composerDraftContextKey ||
          activeDraftContext === conversationDraftKey ||
          activeDraftContext === draftKey) &&
        !isComposerDraftEmpty(latestDraft)
      ) {
        saveComposerDraftForContext(activeDraftContext, latestDraft);
        return;
      }
      const storedDraft = getComposerDraftForContext(draftKey);
      if (confirmed) {
        if (composerDraftMatchesSavedDraft(storedDraft, sentDraft)) {
          clearComposerDraftForContext(composerDraftContextKey);
          clearComposerDraftForContext(conversationDraftKey);
          clearComposerDraftForContext(draftKey);
        }
        return;
      }
      if (storedDraft && !composerDraftMatchesSavedDraft(storedDraft, sentDraft)) return;
      saveComposerDraftForContext(draftKey, {
        text: sentDraft.savedDraftText,
        images: sentDraft.savedDraftImages,
        contextRefs: sentDraft.savedDraftContextRefs,
      });
    };
    const restoreSentDraft = () => {
      if (transaction.accepted) { finishPendingDraft(true); return; }
      finishPendingDraft(false);
      if (!transaction.canRestore(currentComposerState(), sentConversationDraftKey())) return;
      applySavedComposerDraft(sentDraft);
    };

    try {
      if (trackedGoal || pendingGoalEdit) {
        const current = await conversationGoalProductFlow.reserveUserTurn(conversationId);
        userTurnReserved = true;
        if (trackedGoal && (current?.goalId !== trackedGoal.goalId ||
            ['paused', 'error', 'achieved'].includes(current.status))) trackedGoal = null;
        else if (trackedGoal) trackedGoal = current;
        if (pendingGoalEdit && current?.goalId !== pendingGoalEdit.goalId) pendingGoalEdit = null;
        else if (pendingGoalEdit) pendingGoalEdit = current;
      }
      if (goalComposerEditSession && !pendingGoalEdit) return;
      if (agsdlContext?.contextKind === "runtime" && !ownsUnchangedComposer()) return;
      const sendPromise = sendMessage({
        onUserMessagePublished: () => { transaction.accept(); finishPendingDraft(true); },
        conversationId,
        content,
        hiddenContext: serializeAgsdlChatContext(agsdlContext?.conversationId === conversationId ? agsdlContext : undefined, runtimeCapture),
        contextRefs: capturedRefs ?? [],
        taskId: implementTaskIdForSend,
        images: imagesForMessage,
        ...(internalAgentProfile ? { internalAgentProfile } : {}),
      });
      if (clearsComposerImmediately) {
        pendingDraftContextKeys.forEach((contextKey) => {
          pendingSentComposerDraftContextKeysRef.current.add(contextKey);
        });
        composerEditorRef.current?.clear();
        clearComposerContextRefs();
        setComposerImages([]);
        setInputValue('');
        latestComposerDraftRef.current = {
          text: '',
          images: [],
          contextRefs: [],
        };
        composerDraftRevisionRef.current += 1;
        transaction.markCleared(composerDraftRevisionRef.current);
        resetPromptHistoryNavigation();
      }
      const result = await sendPromise;
      if (result.status === 'sent') {
        if (pendingGoalEdit && goalCommand?.kind === 'activate') {
          try {
            trackedGoal = await conversationGoalProductFlow.activate(conversationId, goalCommand.objective,
              selectedProviderId, selectedModelId, selectedReasoningEffort, pendingGoalEdit);
          } catch (error) {
            notify.error(t('goal.saveFailed', 'Could not save Goal'), { description: toServiceError(error).message });
          }
        }
        if (trackedGoal) {
          if (result.assistantMessageId) {
            const goal = await conversationGoalProductFlow.status(conversationId, 'executor_running', null, trackedGoal);
            if (goal) conversationGoalProductFlow.track(conversationId, result.turnId, result.assistantMessageId, goal.goalId);
          } else {
            await conversationGoalProductFlow.status(conversationId, 'error',
              'The executor turn did not return a saved assistant response.', trackedGoal);
          }
        }
        if (internalAgentProfile) {
          clearConflictAssistantInternalAgentProfile(conversationId);
        }
        if (goalComposerEditSession) {
          const targetDraftKey = `conversation:${goalComposerEditSession.conversationId}`;
          if (
            goalComposerEditSessionRef.current === goalComposerEditSession &&
            activeComposerDraftContextKeyRef.current === targetDraftKey
          ) {
            saveComposerDraftForContext(targetDraftKey, {
              text: goalComposerEditSession.savedDraftText,
              images: [...goalComposerEditSession.savedDraftImages],
              contextRefs: cloneContextRefs(goalComposerEditSession.savedDraftContextRefs),
            });
            restoreGoalComposerDraft(goalComposerEditSession);
          }
        } else {
          finishPendingDraft(true);
        }
        resetPromptHistoryNavigation();
      } else if (trackedGoal) {
        await conversationGoalProductFlow.status(conversationId, 'paused', null, trackedGoal);
        if (clearsComposerImmediately) restoreSentDraft();
      } else if (clearsComposerImmediately) {
        restoreSentDraft();
      }
    } catch (error) {
      if (trackedGoal) {
        await conversationGoalProductFlow.status(conversationId, 'error', toServiceError(error).message, trackedGoal);
      }
      if (clearsComposerImmediately) restoreSentDraft();
      // Source prevalidation can reject before the chat store publishes a runtime error.
      const submissionError = toServiceError(error);
      setComposerSubmissionErrors((current) => ({
        ...current,
        [sentConversationDraftKey()]: submissionError,
      }));
    } finally {
      if (userTurnReserved) conversationGoalProductFlow.releaseUserTurn(conversationId);
    }
  };

  const handlePauseGoal = useCallback(() => {
    if (!selectedConversationId) return;
    if (isBusySending) stopStreaming();
    void conversationGoalProductFlow.pause(selectedConversationId).catch((error) =>
      notify.error(t('goal.pauseFailed', 'Could not pause Goal'), { description: toServiceError(error).message }));
  }, [isBusySending, selectedConversationId, stopStreaming, t]);

  const handleResumeGoal = useCallback(() => {
    if (!selectedConversationId) return;
    void conversationGoalProductFlow.resume(selectedConversationId).catch((error) =>
      notify.error(t('goal.resumeFailed', 'Could not resume Goal'), { description: toServiceError(error).message }));
  }, [selectedConversationId, t]);

  const handleEditGoal = useCallback(() => {
    if (
      !activeConversationGoal ||
      !selectedConversationId ||
      goalComposerEditSession ||
      composerEditSession ||
      activeQuestionnaire ||
      activePendingToolApproval ||
      isConversationMutationPending
    ) {
      return;
    }
    const savedDraft: GoalComposerEditSession = {
      conversationId: selectedConversationId,
      goalId: activeConversationGoal.goalId,
      savedDraftText: composerEditorRef.current?.getTextContent() ?? inputValue,
      savedDraftImages: [...composerImages],
      savedDraftContextRefs: cloneContextRefs(composerContextRefs),
    };
    const goalDraft = `/goal ${activeConversationGoal.objective}`;
    saveComposerDraftForContext(composerDraftContextKey, {
      text: savedDraft.savedDraftText,
      images: savedDraft.savedDraftImages,
      contextRefs: savedDraft.savedDraftContextRefs,
    });
    goalComposerEditSessionRef.current = savedDraft;
    setGoalComposerEditSession(savedDraft);
    clearComposerContextRefs();
    setComposerImages([]);
    setInputValue(goalDraft);
    composerEditorRef.current?.setText(goalDraft, []);
    resetPromptHistoryNavigation();
    window.requestAnimationFrame(() => composerEditorRef.current?.focus());
  }, [
    activeConversationGoal,
    activeQuestionnaire,
    activePendingToolApproval,
    clearComposerContextRefs,
    composerDraftContextKey,
    composerEditSession,
    composerContextRefs,
    composerImages,
    goalComposerEditSession,
    inputValue,
    isConversationMutationPending,
    resetPromptHistoryNavigation,
    saveComposerDraftForContext,
    selectedConversationId,
  ]);

  const handleStopGoal = useCallback(() => {
    if (!selectedConversationId) return;
    if (isBusySending) stopStreaming();
    void conversationGoalProductFlow.stop(selectedConversationId).catch((error) =>
      notify.error(t('goal.stopFailed', 'Could not stop Goal'), { description: toServiceError(error).message }));
  }, [isBusySending, selectedConversationId, stopStreaming, t]);

  const handleStopStreaming = useCallback(() => {
    if (
      selectedConversationId &&
      activeConversationGoal?.status === 'executor_running'
    ) {
      void conversationGoalProductFlow.pause(selectedConversationId);
    }
    stopStreaming();
  }, [
    activeConversationGoal?.status,
    selectedConversationId,
    stopStreaming,
  ]);

  const speechDictation = useSpeechDictation({
    contextKey: composerDraftContextKey,
    enhancementContext: speechEnhancementContext,
    onInterimTranscript: (text) => {
      const editor = composerEditorRef.current;
      const previousText = editor?.getTextContent() ?? inputValue;
      const composedText = editor?.insertTextAtSelection(text, 'contextual') ?? text;
      pendingSpeechInsertionRef.current = locateSpeechComposerInsertion(
        previousText,
        composedText,
        text,
      );
    },
    onTranscript: (text, completion) => {
      const editor = composerEditorRef.current;
      const pendingInsertion = pendingSpeechInsertionRef.current;
      pendingSpeechInsertionRef.current = null;
      let composedText: string;
      if (editor && pendingInsertion) {
        const currentText = editor.getTextContent();
        const replacedText = replaceSpeechComposerInsertion(currentText, pendingInsertion, text);
        if (replacedText !== null) {
          editor.setText(replacedText);
          composedText = replacedText;
        } else {
          composedText = currentText;
        }
      } else {
        composedText = editor?.insertTextAtSelection(text, 'contextual') ?? text;
      }
      if (completion === 'send') {
        void sendComposerMessage(composedText);
      }
    },
    onError: ({ code, detail }) => {
      const message = t(`speech.errors.${code}`, {
        defaultValue: t('speech.errors.transcription-failed', 'Speech transcription failed.'),
      });
      notify.error(t('speech.errors.title', 'Dictation unavailable'), {
        description: detail ? `${message} ${detail}` : message,
      });
    },
    onEnhancementError: () => {
      notify.warning(
        t('speech.errors.enhancement-failed-title', 'Smart cleanup unavailable'),
        {
          description: t('speech.errors.enhancement-failed', 'Macro kept the raw transcript.'),
        },
      );
    },
  });
  const showSpeechRecordingBar =
    speechDictation.phase === 'recording' ||
    speechDictation.phase === 'transcribing';
  const isSpeechEnhancing = speechDictation.phase === 'enhancing';

  const handleSend = async () => {
    if (speechDictation.isBusy) return;
    await sendComposerMessage();
  };

  const handleQuestionnaireAnswer = async (answer: string) => {
    if (
      !selectedConversationId ||
      isConversationMutationPending ||
      isConversationPending
    ) return;
    const recorded = recordActiveQuestionnaireAnswer(
      selectedConversationId,
      answer,
    );
    if (!recorded?.completed) {
      return;
    }
    try {
      await submitActiveQuestionnaire(selectedConversationId);
    } catch {
      // The store exposes the visible error state.
    }
  };

  const handleQuestionnaireSubmit = async () => {
    await handleQuestionnaireAnswer(activeQuestionnaireSubmitValue);
  };

  const handleQuestionnaireStepChange = (stepIndex: number) => {
    if (
      !activeQuestionnaire ||
      isConversationMutationPending ||
      isConversationPending
    ) return;
    setActiveQuestionnaireStep(activeQuestionnaire.conversationId, stepIndex);
  };

  const handleEditStart = useMessageAction((message: ChatMessage) => {
    if (
      message.portable_history ||
      composerEditSession ||
      goalComposerEditSession ||
      isConversationMutationPending ||
      activePendingToolApproval
    ) {
      return;
    }

    if (message.questionnaire_response_summary) {
      const opened = startQuestionnaireResponseEdit(message.id);
      if (opened) {
        setComposerEditSession(null);
      }
      return;
    }

    if (activeQuestionnaire) {
      return;
    }

    let content = message.content;
    const messageContextRefs = cloneContextRefs(message.context_refs);
    if (!messageContextRefs.some(ref => ref.kind === 'agsdl')) {
      const legacy = legacyAgsdlReference(message.hidden_context, message.conversation_id, message.id);
      if (legacy) {
        messageContextRefs.push(legacy);
        content = `${referenceText(legacy.kind, legacy.id, legacy.title)} ${content}`;
      }
    }
    const draftText = composerEditorRef.current?.getTextContent() ?? inputValue;
    const session: ComposerEditSession = {
      messageId: message.id,
      originalContent: content,
      savedDraftText: draftText,
      savedDraftImages: [...composerImages],
      savedDraftContextRefs: [...composerContextRefs],
    };
    setComposerEditSession(session);
    replaceComposerContextRefs(messageContextRefs, selectedConversationId);
    setComposerImages(getMessageImages(message.id));
    setInputValue(content);
    setPromptHistoryIndex(null);
    composerEditorRef.current?.setText(content, messageContextRefs);
    requestAnimationFrame(() => {
      composerEditorRef.current?.focus();
    });
  });

  const handleEditCancel = useMessageAction(() => {
    if (!composerEditSession) return;
    clearComposerSubmissionError(composerDraftContextKey);
    restoreComposerDraft(composerEditSession);
  });

  const handleEditCommitted = useCallback(() => {
    const session = composerEditSession;
    if (!session) return;
    restoreComposerDraft(session);
  }, [composerEditSession, restoreComposerDraft]);

  const handleQuestionnaireCancel = () => {
    if (!activeQuestionnaire) {
      return;
    }
    cancelQuestionnaireSession(activeQuestionnaire.conversationId);
  };

  const {
    pendingReplayConfirmation,
    isReplayConfirmationSubmitting,
    requestReplay,
    cancelReplayConfirmation,
    confirmReplayConfirmation,
  } = useAgentCodeReplayConfirmation({
    getAgentCodeReplayPreview,
    restoreAgentCodeForReplay,
    rollbackPendingAgentCodeReplay,
    editMessage,
    setMessageImages,
    getMessageImages,
    onEditCommitted: handleEditCommitted,
  });

  useEffect(() => {
    const handleSecondarySend = () => {
      if (!isBusySending) return;
      void sendComposerMessage(
        undefined,
        activeTurnSendBehavior === 'steer' ? 'queue' : 'steer',
      );
    };
    window.addEventListener('macro:composer-secondary-send', handleSecondarySend);
    return () => window.removeEventListener('macro:composer-secondary-send', handleSecondarySend);
  });

  const handleCopy = useMessageAction(async (content: string, messageId: string) => {
    await navigator.clipboard.writeText(content);
    if (copyFeedbackTimeoutRef.current !== null) clearTimeout(copyFeedbackTimeoutRef.current);
    setCopiedMessageId(messageId);
    copyFeedbackTimeoutRef.current = setTimeout(() => {
      copyFeedbackTimeoutRef.current = null;
      setCopiedMessageId(null);
    }, 2000);
  });

  const handleRetryAssistantPersistence = useCallback(async (messageId: string) => {
    try {
      await retryAssistantPersistence(messageId);
    } catch {
      // The message card keeps the updated persistence error visible.
    }
  }, [retryAssistantPersistence]);

  const handleDeleteUnsavedAssistantResponse = useCallback(async (messageId: string) => {
    try {
      await deleteUnsavedAssistantResponse(messageId);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : String(error));
    }
  }, [deleteUnsavedAssistantResponse]);

  const handleRegenerate = useMessageAction(async (messageId: string, content: string) => {
    if (useChatStore.getState().messages.find(message => message.id === messageId)?.portable_history) return;
    try {
      await requestReplay({ kind: 'regenerate', messageId, content });
    } catch (error) {
      notify.error(toServiceError(error).message);
    }
  });

  const canSend =
    !isAttachingFiles &&
    !isComposerDisabled &&
    !activeQuestionnaire &&
    !isConversationPending &&
    (
      goalComposerEditSession
        ? parseConversationGoalCommand(inputValue)?.kind === 'activate'
        : composerEditSession
        ? Boolean(inputValue.trim())
        : isImplementComposerInKickoffMode
        ? Boolean(inputValue.trim())
        : Boolean(inputValue.trim()) || composerImages.length > 0 || composerContextRefs.length > 0
    );
  const sendLabel = composerEditSession ? t('common.save') : t('chat.send');
  const isGoalComposerDraft = useMemo(
    () => !composerEditSession && parseConversationGoalCommand(inputValue) !== null,
    [composerEditSession, inputValue],
  );
  useLayoutEffect(() => {
    if (mode !== 'Implement' || !selectedTaskId || isComposerDisabled || isAttachingFiles ||
        composerEditSession || goalComposerEditSession || isGoalComposerDraft) return;
    return bindBrowserComposer(selectedTaskId, text => {
      const editor = composerEditorRef.current;
      if (!editor || useAppStore.getState().selectedTaskId !== selectedTaskId ||
          renderedComposerDraftContextKeyRef.current !== composerDraftContextKey) return false;
      const next = [editor.getTextContent(), text].filter(Boolean).join('\n\n');
      setInputValue(next);
      editor.setText(next, composerContextRefs);
      resetPromptHistoryNavigation();
      editor.focus();
      return true;
    });
  }, [mode, selectedTaskId, isComposerDisabled, isAttachingFiles, composerEditSession, goalComposerEditSession,
    isGoalComposerDraft, composerDraftContextKey, composerContextRefs, resetPromptHistoryNavigation]);
  const handleRemoveGoalComposerCommand = useCallback(() => {
    if (goalComposerEditSession) {
      restoreGoalComposerDraft(goalComposerEditSession);
      window.requestAnimationFrame(() => composerEditorRef.current?.focus());
      return;
    }
    const currentText = composerEditorRef.current?.getTextContent() ?? inputValue;
    const goalCommand = parseConversationGoalCommand(currentText);
    if (!goalCommand) return;

    const nextText = goalCommand.kind === 'activate' ? goalCommand.objective : '';
    setInputValue(nextText);
    composerEditorRef.current?.setText(nextText);
    window.requestAnimationFrame(() => composerEditorRef.current?.focus());
  }, [goalComposerEditSession, inputValue, restoreGoalComposerDraft]);

  useEffect(() => {
    if (
      !goalComposerEditSession ||
      parseConversationGoalCommand(inputValue) !== null
    ) {
      return;
    }
    restoreGoalComposerDraft(goalComposerEditSession);
  }, [goalComposerEditSession, inputValue, restoreGoalComposerDraft]);
  const hasComposerSkillReference = useMemo(
    () => composerContextRefs.some((ref) => ref.kind === 'skill'),
    [composerContextRefs]
  );
  const hasComposerSkillMention = useMemo(
    () => /(?:\$[A-Za-z0-9_-]{1,80}\b|\[skill:\s*[^\]]+\])/i.test(inputValue),
    [inputValue]
  );
  const showSkillNativeToolWarning =
    !nativeToolsSupported && (hasComposerSkillReference || hasComposerSkillMention);

  const navigatePromptHistory = useCallback((direction: 'up' | 'down') => {
    if (goalComposerEditSession) return;
    if (promptHistory.length === 0) return;

    if (direction === 'up') {
      const currentText = composerEditorRef.current?.getTextContent() ?? inputValue;
      const effectiveHistoryIndex =
        promptHistoryIndex ?? findPromptHistoryIndexByText(currentText);

      if (effectiveHistoryIndex === null) {
        setDraftBeforeHistory(getComposerDraftSnapshot(currentText));
        const lastIndex = promptHistory.length - 1;
        setPromptHistoryIndex(lastIndex);
        applyComposerDraftSnapshot(promptHistory[lastIndex]);
        return;
      }

      if (promptHistoryIndex === null) {
        setDraftBeforeHistory(getComposerDraftSnapshot(currentText));
      }

      if (effectiveHistoryIndex > 0) {
        const nextIndex = effectiveHistoryIndex - 1;
        setPromptHistoryIndex(nextIndex);
        applyComposerDraftSnapshot(promptHistory[nextIndex]);
      } else if (promptHistoryIndex === null) {
        setPromptHistoryIndex(effectiveHistoryIndex);
      }
      return;
    }

    if (promptHistoryIndex === null) return;

    if (promptHistoryIndex < promptHistory.length - 1) {
      const nextIndex = promptHistoryIndex + 1;
      setPromptHistoryIndex(nextIndex);
      applyComposerDraftSnapshot(promptHistory[nextIndex]);
      return;
    }

    setPromptHistoryIndex(null);
    applyComposerDraftSnapshot(draftBeforeHistory);
  }, [
    applyComposerDraftSnapshot,
    draftBeforeHistory,
    findPromptHistoryIndexByText,
    getComposerDraftSnapshot,
    goalComposerEditSession,
    inputValue,
    promptHistory,
    promptHistoryIndex,
  ]);

  useEffect(() => {
    resetPromptHistoryNavigation();
  }, [resetPromptHistoryNavigation, selectedConversationId]);

  useEffect(() => {
    const handlePromptHistoryEvent = (event: Event) => {
      const customEvent = event as CustomEvent<{ direction?: 'up' | 'down' }>;
      const direction = customEvent.detail?.direction;
      if (!direction) return;
      navigatePromptHistory(direction);
    };

    window.addEventListener('macro:prompt-history', handlePromptHistoryEvent as EventListener);
    return () => {
      window.removeEventListener('macro:prompt-history', handlePromptHistoryEvent as EventListener);
    };
  }, [navigatePromptHistory]);

  useEffect(() => {
    const handleFocusMessage = (event: Event) => {
      const customEvent = event as CustomEvent<{ messageId?: string }>;
      const messageId = customEvent.detail?.messageId;
      if (!messageId) return;

      const targetIndex = messageIndexById.get(messageId);
      if (typeof targetIndex === 'number') {
        scrollToMessageIndex(targetIndex, { align: 'center' });
      }

      requestAnimationFrame(() => {
        const target = document.getElementById(`chat-message-${messageId}`);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
      setHighlightedMessageId(messageId);
      window.setTimeout(() => {
        setHighlightedMessageId((current) => (current === messageId ? null : current));
      }, 1800);
    };

    window.addEventListener('macro:focus-message', handleFocusMessage as EventListener);
    return () => {
      window.removeEventListener('macro:focus-message', handleFocusMessage as EventListener);
    };
  }, [messageIndexById, scrollToMessageIndex]);

  const modelControls = (
    <div className="flex min-w-0 flex-wrap items-center gap-2" data-tour-id="chat-control-row">
      <ModelDropdown
        isOpen={openModelSelector === 'model'}
        onOpenChange={(open) => setOpenModelSelector((current) => open ? 'model' : current === 'model' ? null : current)}
      />
      <ReasoningDropdown
        isOpen={openModelSelector === 'reasoning'}
        onOpenChange={(open) => setOpenModelSelector((current) => open ? 'reasoning' : current === 'reasoning' ? null : current)}
      />
    </div>
  );

  return (
    <main
      className="flex h-full min-h-0 min-w-0 overflow-hidden bg-background"
      data-tour-id="chat-surface"
    >
      {/* Main Chat Area */}
      <div
        className="flex-1 flex min-h-0 min-w-0 flex-col overflow-hidden"
        data-chat-conversation-panel
      >
        {/* Header */}
        <header
          className={cn(
            "flex items-center justify-between px-4 bg-card/30",
            libraryMode ? "architect-panel-heading" : "h-14 border-b border-border/50",
          )}
          data-tour-id="mode-context-header"
          data-chat-conversation-header
        >
          <div className="flex items-center gap-3 min-w-0">
            {mode === 'Implement' && selectedTask ? (
              <button
                type="button"
                onClick={() => setExecutionGraphTask(selectedTask)}
                aria-label={t('implement.viewExecutionGraph', 'View workflow')}
                title={t('implement.viewExecutionGraph', 'View workflow')}
                aria-haspopup="dialog"
                className="h-8 w-8 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center shrink-0 transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                <Icon name={modeHeader.icon} size={14} className="text-primary" />
              </button>
            ) : (
              <div className="h-8 w-8 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center shrink-0">
                <Icon name={modeHeader.icon} size={14} className="text-primary" />
              </div>
            )}
            {canShowImplementTaskTodoDropdown && (
              <Suspense fallback={null}>
                <ImplementTaskTodoDropdown
                  taskTitle={modeHeader.title}
                  todos={selectedTaskTodos}
                  isOpen={isTaskTodoDropdownOpen}
                  onToggle={() => setIsTaskTodoDropdownOpen((current) => !current)}
                  rootRef={taskTodoDropdownRef}
                />
              </Suspense>
            )}
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-sm font-medium text-foreground">{modeHeader.title}</h1>
                {demoWorkflowJourney && mode === 'Implement' && selectedTask?.status === 'Completed' && (
                  <span className="shrink-0 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">{agsdlT('agsdl.taskState.completed')}</span>
                )}
              </div>
              {hasVerifiedConflictContext && conflictAssistantContext ? (
                <div className="mt-0.5 truncate text-xs text-muted-foreground" data-testid="conflict-assistant-context">
                  {t('footer.sync.conflictReadOnly', 'Read-only conflict inspection')} · {conflictAssistantContext.kind === 'metadata' ? '@macro' : t('footer.sync.remoteNeededCode', 'code')} · {conflictAssistantContext.repositories.map(repo => `${projectNameById.get(repo.projectId) ?? repo.projectId}: ${repo.branch}`).join(', ')}
                </div>
              ) : mode === 'Implement' && selectedTaskContextItems.length > 0 ? (
                <div
                  className="mt-0.5 flex min-w-0 items-center gap-1 overflow-hidden text-xs text-muted-foreground"
                  data-testid="implement-active-task-context"
                  title={selectedTaskContextItems
                    .map(({ label, value }) => `${label}: ${value}`)
                    .join(' • ')}
                >
                  {selectedTaskContextItems.map(({ label, value }, index) => (
                    <React.Fragment key={label}>
                      {index > 0 && <span aria-hidden="true">•</span>}
                      <span className="min-w-0 truncate">
                        <span className="font-medium text-foreground/70">{label}:</span>{' '}
                        {value}
                      </span>
                    </React.Fragment>
                  ))}
                </div>
              ) : modeHeader.subtitle ? (
                <div className="flex items-center gap-2 mt-0.5">
                  <span className="text-muted-foreground text-xs truncate">{modeHeader.subtitle}</span>
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {connectReady && selectedConversationId && currentConversation?.scope_mode === 'Chat' && !currentConversation.project_id && !currentConversation.group_id && !currentConversation.task_id && <button type="button" className="rounded p-1.5 text-muted-foreground hover:bg-accent" title={t('chat.transfer.title')} aria-label={t('chat.transfer.title')} onClick={() => { try { setTransferPorts(macroConnectReaderPorts(macroPilotNativeClient)); } catch { notify.error(t('chat.transfer.errors.unavailable')); } }}><ArrowRightLeft aria-hidden="true" size={14} /></button>}
            {selectedConversationId && currentConversation?.scope_mode === 'Chat' && !currentConversation.project_id && !currentConversation.group_id && !currentConversation.task_id && (
              <button type="button" className="rounded p-1.5 text-muted-foreground hover:bg-accent" title={t('chat.archive.title')} aria-label={t('chat.archive.title')} onClick={() => setArchiveReaderOpen(true)}><Icon name="archive" size={14} /></button>
            )}
            {currentConversation?.project_id && (
              <Suspense fallback={null}>
                <GoalAuditArtifactsButton key={`${currentConversation.project_id}:${currentConversation.id}:${activeConversationGoal?.goalId ?? ''}`}
                  projectId={currentConversation.project_id}
                  conversationId={currentConversation.id} goalId={activeConversationGoal?.goalId}
                  refreshKey={activeConversationGoal?.revision ?? 0} />
              </Suspense>
            )}
            {shouldShowContextIndicator && selectedConversationId && !releaseDemo && (
              <Suspense fallback={null}>
                <ContextWindowIndicator
                  diagnostics={contextDiagnostics}
                  compactionStatus={activeCompactionStatus}
                  isCompacting={isActiveContextCompacting}
                  activityLabel={manualCompactionActivityLabel}
                  canCompactNow={!isConversationMutationPending && !isManualCompacting}
                  manualCompactionDisabledReason={manualCompactionDisabledReason}
                  manualCompactionFeedback={manualCompactionFeedback}
                  onRefresh={() => {
                    void runContextDiagnosticsRefresh();
                  }}
                  onCompactNow={handleManualCompaction}
                />
              </Suspense>
            )}
            {headerActions}
          </div>
        </header>

        {activeConversationGoal && (
          <Suspense fallback={null}>
            <ConversationGoalBanner
              goal={activeConversationGoal}
              onEdit={handleEditGoal}
              onPause={handlePauseGoal}
              onResume={handleResumeGoal}
              onStop={handleStopGoal}
            />
          </Suspense>
        )}

        {/* Conversation Content */}
        <div
          ref={scrollContainerRef}
          className={cn(
            "min-h-0 flex-1 overflow-y-auto",
            (isConversationPending || !isArchitectLibrarySelectionMissing) && "px-12 pt-8 pb-4",
            ((releaseDemo && transcriptItems.length === 2) || transcriptDemo) && "[&_[data-chat-message-role=user]>div]:ml-0"
          )}
          style={{
            overflowAnchor: separatorState === 'detached' ? 'none' : undefined,
          }}
          data-tour-id="chat-transcript"
        >
          {isConversationPending ? (
            <div className="flex items-center justify-center h-full">
              <div className="text-center space-y-4">
                <div className="w-16 h-16 mx-auto rounded-xl bg-card border border-border flex items-center justify-center">
                  <SpinnerIcon size={24} className="text-muted-foreground" />
                </div>
                <div>
                  <p className="text-muted-foreground text-sm">
                    {t('chat.loadingConversation', 'Restoring conversation...')}
                  </p>
                </div>
              </div>
            </div>
          ) : isModeProjectWorkspaceMissing ? (
            <ProjectWorkspaceEmptyState
              stateKind={workspaceState.kind}
              onPrimaryAction={() => openProjectModal(null)}
            />
          ) : isArchitectLibrarySelectionMissing ? (
            <PanelEmptyState compact icon="compass" description={missingArchitectPlanMessage} />
          ) : isArchitectPlanSelectionMissing ? (
            <div className="flex items-center justify-center h-full">
              <div className="text-center space-y-4">
                <div className="w-16 h-16 mx-auto rounded-xl bg-card border border-border flex items-center justify-center">
                  <Icon name={import.meta.env.DEV && import.meta.env.VITE_MACRO_DEMO === '1' ? 'pencil-ruler' : 'compass'} size={24} className="text-muted-foreground" />
                </div>
                <p className="text-muted-foreground text-sm">
                  {missingArchitectPlanMessage}
                </p>
                <button
                  ref={missingArchitectPlanActionRef}
                  type="button"
                  onClick={handleMissingArchitectPlanAction}
                  disabled={isMissingArchitectPlanActionDisabled}
                  data-tour-id="architect-empty-plan-action"
                  className={cn(
                    'inline-flex h-9 items-center gap-2 rounded-lg border px-3 text-sm font-medium transition-colors',
                    isMissingArchitectPlanActionPending
                      ? 'border-border bg-muted text-muted-foreground cursor-wait'
                      : isMissingArchitectPlanActionDisabled
                        ? 'border-border bg-muted text-muted-foreground cursor-not-allowed'
                      : 'border-primary/30 bg-primary/10 text-primary hover:bg-primary hover:text-primary-foreground'
                  )}
                >
                  <Icon
                    name={
                      isMissingArchitectPlanActionPending
                        ? 'loader'
                        : missingArchitectPlanActionKind === 'create'
                          ? 'plus'
                          : missingArchitectPlanActionKind === 'configure'
                            ? 'settings'
                          : 'list'
                    }
                    size={14}
                    className={cn(isMissingArchitectPlanActionPending && 'animate-spin')}
                  />
                  {missingArchitectPlanActionLabel}
                </button>
              </div>
            </div>
          ) : isSelectedTaskDependencyBlocked && selectedTask ? (
            <TaskBlockedState
              title={t('implement.taskBlockedTitle', 'Task blocked')}
              message={selectedTaskBlockedMessage}
              help={t(
                'implement.taskBlockedConversationHelp',
                'Complete the prerequisite tasks before starting implementation here.'
              )}
            />
          ) : selectedConversationId && transcriptItems.length > 0 ? (<>
            <div className={cn("mx-auto relative", transcriptDemo ? "max-w-3xl" : "max-w-4xl")} style={{ height: renderedMessageTotalSize }}>
              {renderedMessageItems.map((virtualItem) => {
                if (virtualItem.item.kind === 'compaction_boundary') {
                  const previousItem = transcriptItems[virtualItem.index - 1];
                  const compactTopSpacing =
                    previousItem?.kind === 'message' &&
                    previousItem.message.role === 'assistant';
                  return (
                    <CompactionBoundaryRow
                      key={virtualItem.key}
                      virtualItem={virtualItem}
                      measureElement={measureMessageElement}
                      compactTopSpacing={compactTopSpacing}
                    />
                  );
                }
                if (virtualItem.item.kind === 'compaction_progress') {
                  const previousItem = transcriptItems[virtualItem.index - 1];
                  const compactTopSpacing =
                    previousItem?.kind === 'message' &&
                    previousItem.message.role === 'assistant';
                  return (
                    <CompactionProgressRow
                      key={virtualItem.key}
                      virtualItem={virtualItem}
                      measureElement={measureMessageElement}
                      phase={virtualItem.item.phase}
                      compactTopSpacing={compactTopSpacing}
                    />
                  );
                }

                const virtualMessage = virtualItem as RenderedMessageItem;
                const message = virtualMessage.item.message;
                const isEditing = composerEditSession?.messageId === message.id;
                const messageImages = message.role === 'user' || message.portable_history ? getMessageImages(message.id) : [];
                const assistantActivity: AssistantMessageActivity =
                  message.id === streamingAssistantActivityMessageId ? 'streaming' : null;
                return (
                  <MemoizedChatMessageRow
                    key={virtualMessage.key}
                    virtualMessage={virtualMessage}
                    measureElement={measureMessageElement}
                    assistantActivity={assistantActivity}
                    showToolTraces
                    isEditing={isEditing}
                    messageImages={messageImages}
                    isCopied={copiedMessageId === message.id}
                    isHighlighted={highlightedMessageId === message.id}
                    onImageMouseDown={preventImageMouseDown}
                    onOpenImagePreview={openImagePreview}
                    onEditCancel={handleEditCancel}
                    onCopy={handleCopy}
                    onRetryPersistence={handleRetryAssistantPersistence}
                    onDeleteUnsavedResponse={handleDeleteUnsavedAssistantResponse}
                    onEditStart={handleEditStart}
                    onRegenerate={handleRegenerate}
                    skillTurnFeedback={skillTurnFeedbackByMessageId[message.id]}
                    privateCall={message.role === 'assistant' && !message.portable_history &&
                      activePrivateCall?.assistantMessageId === message.id ? activePrivateCall : undefined}
                    standaloneLaunchProgress={
                      visibleStandaloneLaunchProgress?.userMessageId === message.id
                        ? visibleStandaloneLaunchProgress
                        : null
                    }
                  />
                );
              })}
            </div>
            {releaseDemo && transcriptItems.length === 2 && (
              <div className="mx-2 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-border bg-card px-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">Préparer le lancement dans Operate</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">Enregistrez la version du système que vous souhaitez lancer.</p>
                </div>
                <button type="button" disabled={isComposerDisabled || !!inputValue.trim()} className="shrink-0 rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                  onClick={() => {
                    const editor = composerEditorRef.current;
                    if (editor?.getTextContent().trim()) return;
                    void sendComposerMessage('Enregistre une version du système.');
                  }}>Enregistrer une version</button>
              </div>
            )}
            {nextDemoTask && <div className="mx-auto max-w-4xl px-2 pb-4">
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2.5 text-xs">
                <span className="text-muted-foreground">{agsdlT('agsdl.authoring030.nextStep')}</span>
                <span className="font-semibold">{nextDemoTask.title}</span>
                {nextDemoTask.status === 'Completed' && <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-600 dark:text-emerald-400">{agsdlT('agsdl.taskState.completed')}</span>}
                <button type="button" className="rounded bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() => void useTaskStore.getState().activateTask(nextDemoTask.id).catch(error => notify.error(toServiceError(error).message))}>
                  {agsdlT('agsdl.graphInteraction.openTask')}
                </button>
              </div>
            </div>}
            {demoWorkflowJourney && mode === 'Implement' && selectedTask?.task_source === 'standalone' && selectedTask.status === 'InReview' && (
              <div className="mx-auto max-w-4xl px-2 pb-4">
                <button type="button" className="rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() => {
                    const tasks = useTaskStore.getState();
                    if (tasks.getTaskById(selectedTask.id)?.status !== 'InReview') return;
                    void tasks.setTaskStatus(selectedTask.id, 'Completed').then(() => {
                      const current = useTaskStore.getState();
                      if (current.getTaskById(selectedTask.id)?.status !== 'Completed' && current.lastError) notify.error(current.lastError);
                    }).catch(error => notify.error(toServiceError(error).message));
                  }}>{agsdlT('agsdl.demoLaunch.reviewConfirm')}</button>
              </div>
            )}
          </>) : (
            <div className="flex items-center justify-center h-full">
              <div className="text-center space-y-4">
                <div className="w-16 h-16 mx-auto rounded-xl bg-card border border-border flex items-center justify-center">
                  <Icon name={selectedConversationId ? 'message-square' : 'sparkles'} size={24} className="text-muted-foreground" />
                </div>
                <div>
                  {selectedConversationId ? (
                    <p className="text-muted-foreground text-sm">{architectEmptyHint}</p>
                  ) : mode === 'Implement' ? (
                    <p className="text-muted-foreground text-sm">
                      {selectedTask
                        ? selectedTaskRequiresKickoff
                          ? t(
                              'implement.startConversationFromBrief',
                              'Use the task briefing below to start the task conversation.'
                            )
                          : t('chat.typeMessage')
                        : t(
                            'implement.selectTaskToStart',
                            'Select a task to start implementation.'
                          )}
                    </p>
                  ) : (
                    <div>
                      <p className="text-muted-foreground text-sm mb-1">{t('chat.selectProvider')}</p>
                      <button
                        onClick={() => createConversation(t('chat.newConversation'), null, null)}
                        className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium transition-colors"
                      >
                        <Icon name="plus" size={12} />
                        {t('chat.newConversation')}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        <ChatComposerNoticeStack>
          <UnresolvedToolInvocationsNotice
            conversationId={
              hydrationStatus === 'ready' &&
              (restoreStatus === 'ready' ||
                (restoreStatus === 'error' &&
                  activeContextKey !== null &&
                  selectedConversationContextKey === activeContextKey)) &&
              currentConversation?.scope_mode === mode
                ? selectedConversationId : null
            }
            phase={selectedConversationRuntime.phase}
            activeTurnId={selectedConversationRuntime.turnId ?? null}
          />

          {toolApprovalRecoveryError && (
            <ActionableErrorCallout
              className="shrink-0"
              announce
              compact
              presentation={{
                ...presentServiceError(toolApprovalRecoveryError, {
                  fallbackBody: t('chat.toolApprovalRecoveryWarning', 'Some saved tool requests could not be restored. Their data has been kept. You can close this notice and continue chatting.'),
                }),
                severity: 'warning',
                nextStep: null,
              }}
              actionLabel={t('common.close', 'Close')}
              onAction={dismissToolApprovalRecoveryError}
            />
          )}

          {selectedTask && isSelectedTaskDependencyBlocked && currentMessages.length === 0 && (
            <ChatComposerNotice icon="lock" tone="neutral">
              <div className="font-medium text-foreground">
                {t('implement.taskBlockedTitle', 'Task blocked')}
              </div>
              {selectedTaskBlockedMessage && (
                <p className="mt-1">{selectedTaskBlockedMessage}</p>
              )}
            </ChatComposerNotice>
          )}

          {showSkillNativeToolWarning && (
            <ChatComposerNotice icon="triangle-alert" tone="warning">
              {t(
                'skills.nativeToolRequiredWarning',
                'Skills require a native tool-calling model/provider.'
              )}
            </ChatComposerNotice>
          )}

          {isSelectedConversationArchived && (
            <ChatComposerNotice icon="archive" tone="neutral">
              {t(
                'chat.archivedConversationReadOnly',
                'This conversation is archived. Restore it before sending another message.'
              )}
            </ChatComposerNotice>
          )}

          {selectedAdmissionMode === 'restore_hold' && (
            <ChatComposerNotice icon="archive" tone="neutral" testId="restored-conversation-notice">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {t(
                    'chat.restoredCopy.notice',
                    'This conversation comes from a restored backup and stays read-only. Continue in a copy with new identifiers.'
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyRestoredConversation()}
                  disabled={isCopyingRestored}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-muted disabled:opacity-60"
                >
                  {isCopyingRestored && <SpinnerIcon size={12} />}
                  {t('chat.restoredCopy.action', 'Copy to a new conversation')}
                </button>
              </div>
            </ChatComposerNotice>
          )}

          {selectedAdmissionMode === 'frozen' && (
            <ChatComposerNotice icon="lock" tone="neutral">
              {t(
                'chat.admission.frozen',
                'This conversation is being transferred to another computer and is read-only until the transfer ends.'
              )}
            </ChatComposerNotice>
          )}

          {selectedAdmissionMode === 'ceded' && (
            <ChatComposerNotice icon="lock" tone="neutral">
              {t(
                'chat.admission.ceded',
                'This conversation was transferred to another computer. It continues there; this copy is read-only.'
              )}
            </ChatComposerNotice>
          )}

          {showManualDraftComposerNotice && (
            <ChatComposerNotice icon="alert-circle" testId="manual-draft-composer-notice">
              {t(
                'terminal.manualDraftBanner',
                'Send a first message to name this feature and initialize its terminal.'
              )}
            </ChatComposerNotice>
          )}
        </ChatComposerNoticeStack>

        {/* Input Area */}
        <ScrollSeparator state={separatorState} />
        <footer className={cn("bg-card/30 py-3", activeQuestionnaire && mode !== 'Implement' ? "px-12" : "px-3")} data-tour-id="chat-footer">
          <div className={cn("mx-auto flex w-full flex-col gap-3", transcriptDemo ? "max-w-3xl px-2" : activeQuestionnaire && mode !== 'Implement' ? "max-w-4xl px-2" : "max-w-3xl")}>
            {selectedConversationId && hasQueuedMessages && (
              <Suspense fallback={null}>
                <QueuedMessagesPanel conversationId={selectedConversationId} />
              </Suspense>
            )}
            {!activeQuestionnaire && !activePendingToolApproval && <input
              ref={composerFileInputRef}
              type="file"
              multiple
              accept={`${CONVERSATION_ATTACHMENT_ACCEPT},${IMAGE_ATTACHMENT_ACCEPT}`}
              className="hidden"
              aria-hidden="true"
              tabIndex={-1}
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                void addComposerFiles(files);
              }}
            />}
            {!activeQuestionnaire &&
              !activePendingToolApproval &&
              (composerImages.length > 0 || composerFileCitations.length > 0) && (
              <div
                className="flex flex-wrap gap-2 rounded-lg border border-border bg-card/60 p-2"
                role="group"
                aria-label={t('chat.composerAttachments', 'Message attachments')}
              >
                {composerImages.map((image, index) => (
                  <div key={image.id} className="relative w-16 h-16 rounded-md border border-border overflow-hidden bg-muted/30">
                    <button
                      type="button"
                      onMouseDown={preventImageMouseDown}
                      onClick={(event) => openImagePreview(event, image)}
                      className="w-full h-full cursor-zoom-in"
                      title={t('chat.openImage', 'Open image')}
                      aria-label={t('chat.openAttachedImage', 'Open attached image {{index}}', { index: index + 1 })}
                    >
                      <img src={image.dataUrl} alt={t('chat.pastedImage', 'Pasted image')} className="w-full h-full object-cover" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeComposerImage(image.id)}
                      className="absolute top-1 right-1 w-5 h-5 rounded-full bg-background/90 border border-border flex items-center justify-center hover:bg-accent transition-colors"
                      title={t('chat.removeImage', 'Remove image')}
                      aria-label={t('chat.removeAttachedImage', 'Remove attached image {{index}}', { index: index + 1 })}
                    >
                      <Icon name="x" size={11} className="text-muted-foreground" />
                    </button>
                  </div>
                ))}
                {composerFileCitations.map((citation) => (
                  <div
                    key={citation.id}
                    className="flex h-16 min-w-0 max-w-[16rem] items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5"
                  >
                    <Icon name="file-text" size={16} className="shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1" title={citation.snippet}>
                      <p className="truncate text-xs font-medium text-foreground">{citation.title}</p>
                      <p className="text-[11px] text-muted-foreground">{formatComposerAttachmentSize(citation.sizeBytes)}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeCitation(citation.id)}
                      disabled={isComposerDisabled || isAttachingFiles}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                      title={t('chat.removeAttachedFile', 'Remove attached file')}
                      aria-label={t('chat.removeAttachedFileNamed', 'Remove attached file {{file}}', { file: citation.title })}
                    >
                      <Icon name="x" size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {(!activeQuestionnaire || (activePendingToolApproval && !isSelectedConversationArchived)) && modelControls}

            {selectedTask && !isSelectedTaskDependencyBlocked && selectedTaskRequiresKickoff && currentMessages.length === 0 && (
              <div className="rounded-xl border border-border bg-card/70 p-3 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="text-sm font-medium text-foreground">
                      {t('implement.executionBrief', 'Task briefing')}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {selectedTask.description || t('implement.noTaskDescription', 'No task description provided.')}
                    </p>
                    <div
                      className="flex flex-wrap gap-1.5 text-[10px]"
                      data-testid="implement-execution-brief-context"
                    >
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border/70 bg-background/40 px-2 py-0.5 font-semibold text-muted-foreground">
                        <Icon name="git-branch" size={10} className="shrink-0" />
                        {selectedTask.branch_name}
                      </span>
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border/70 bg-background/40 px-2 py-0.5 font-semibold text-muted-foreground">
                        <Icon name="folder" size={10} className="shrink-0" />
                        <span className="truncate">{selectedTaskProjectSummary}</span>
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void sendComposerMessage()}
                    data-tour-id="implement-start-execution"
                    disabled={!canStartImplementExecution || !selectedProviderId || !selectedModelId || isConversationMutationPending}
                    title={
                      !runtimeCapabilities.implementExecution
                        ? t(
                            'implement.remoteExecutionUnavailable',
                            'Implementation actions are unavailable in remote mode.'
                          )
                        : undefined
                    }
                    className={cn(
                      'inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors shrink-0',
                      canStartImplementExecution && selectedProviderId && selectedModelId && !isConversationMutationPending
                        ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                        : 'bg-muted text-muted-foreground cursor-not-allowed'
                    )}
                  >
                    <Icon name="play" size={14} />
                    {t('implement.startExecution', 'Start execution')}
                  </button>
                </div>
              </div>
            )}

            {activePendingToolApproval && !isSelectedConversationArchived ? (
              <Suspense fallback={null}>
                <ToolApprovalFooter
                  pendingApproval={activePendingToolApproval}
                  onAllowOnce={() =>
                    approvePendingToolApprovalOnce(
                      activePendingToolApproval.conversationId,
                    )
                  }
                  onAllowForConversation={() =>
                    approvePendingToolApprovalForConversation(
                      activePendingToolApproval.conversationId,
                    )
                  }
                  onDeny={(reason) =>
                    denyPendingToolApproval(
                      activePendingToolApproval.conversationId,
                      reason,
                    )
                  }
                />
              </Suspense>
            ) : activeQuestionnaire ? (
              <Suspense fallback={null}>
                <QuestionnaireFooter
                  activeQuestionnaire={activeQuestionnaire}
                  modelControls={modelControls}
                  draftText={activeQuestionnaireDraftText}
                  selectedChoice={activeQuestionnaireSelectedChoice}
                  submitValue={activeQuestionnaireSubmitValue}
                  hasPreviousStep={activeQuestionnaireHasPreviousStep}
                  hasNextStep={activeQuestionnaireHasNextStep && !transcriptDemo}
                  answerHint={transcriptDemo ? activeQuestionnaire.currentStepIndex + 1 < activeQuestionnaire.totalSteps
                    ? 'Un clic valide la réponse et ouvre la question suivante.'
                    : 'Un clic valide la dernière réponse.' : undefined}
                  choiceSources={transcriptDemo ? ['Registre des participants', 'Notes de réunion', 'Signaler le prénom comme incertain'] : undefined}
                  freeTextLabel={transcriptDemo ? 'Autre orthographe' : undefined}
                  isBusySending={isBusySending}
                  onAnswer={handleQuestionnaireAnswer}
                  onSubmit={handleQuestionnaireSubmit}
                  onStepChange={handleQuestionnaireStepChange}
                  onDraftTextChange={(value) =>
                    setActiveQuestionnaireDraftText(
                      activeQuestionnaire.conversationId,
                      value,
                    )
                  }
                  onCancel={handleQuestionnaireCancel}
                />
              </Suspense>
            ) : (
              <div className="flex items-center gap-2">
                {isGoalComposerDraft && !showSpeechRecordingBar && (
                  <button
                    type="button"
                    data-chat-goal-command-control="true"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={handleRemoveGoalComposerCommand}
                    aria-label={t('goal.removeCommand', 'Remove Goal command')}
                    title={t('goal.removeCommand', 'Remove Goal command')}
                    className="group relative flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-lg text-primary/80 transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50"
                  >
                    <Icon
                      name="target"
                      size={18}
                      className="transition-[opacity,transform] group-hover:scale-75 group-hover:opacity-0 group-focus-visible:scale-75 group-focus-visible:opacity-0"
                    />
                    <Icon
                      name="x"
                      size={14}
                      className="absolute scale-75 opacity-0 transition-[opacity,transform] group-hover:scale-100 group-hover:opacity-100 group-focus-visible:scale-100 group-focus-visible:opacity-100"
                    />
                  </button>
                  )}
                  {!isGoalComposerDraft && !composerEditSession && !goalComposerEditSession && !showSpeechRecordingBar && (
                    <button
                      type="button"
                      data-tour-id="chat-attachment-button"
                      onClick={() => composerFileInputRef.current?.click()}
                      disabled={isComposerDisabled || isAttachingFiles}
                      aria-label={t('chat.addAttachments', 'Add files or images')}
                      title={t('chat.addAttachments', 'Add files or images')}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Icon name={isAttachingFiles ? 'loader' : 'paperclip'} size={16} className={isAttachingFiles ? 'animate-spin' : undefined} />
                    </button>
                  )}
                <div
                  data-chat-composer-editing={
                    composerEditSession ? 'true' : undefined
                  }
                  data-chat-composer-goal={isGoalComposerDraft ? 'true' : undefined}
                  className={cn(
                    'relative flex min-w-0 flex-1 items-center gap-2 rounded-xl border px-2 py-1.5 transition-[border-color,background-color,box-shadow] duration-200',
                    isGoalComposerDraft
                      ? 'border-primary/40 bg-[linear-gradient(105deg,rgb(var(--primary)/0.11),rgb(var(--card)/0.88)_32%,rgb(var(--card)/0.82))] shadow-[inset_0_1px_0_rgb(var(--primary)/0.12),0_0_0_1px_rgb(var(--primary)/0.04),0_8px_28px_-20px_rgb(var(--primary)/0.65)]'
                      : composerEditSession
                        ? 'border-border bg-card/80 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]'
                        : 'border-border bg-card/80'
                  )}
                  onPasteCapture={handleComposerPaste}
                  onDragOver={(event) => {
                    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
                  }}
                  onDrop={handleComposerDrop}
                  data-tour-id="chat-composer"
                >
                  <div
                    className={cn('min-w-0 flex-1', showSpeechRecordingBar && 'hidden')}
                    aria-hidden={showSpeechRecordingBar || undefined}
                  >
                    <Suspense fallback={<ComposerFallbackStatus />}>
                      <LazyComposerEditor
                        historyKey={`${composerDraftContextKey}:${composerEditSession?.messageId ?? "draft"}`}
                        ref={composerEditorRef}
                        editable={!!selectedProviderId && !!selectedModelId && !isComposerDisabled}
                        readOnly={isSpeechEnhancing}
                        accessibleName={t('chat.messageComposer', 'Message composer')}
                        className={isSpeechEnhancing ? 'speech-cleanup-text' : undefined}
                        placeholder={
                          composerEditSession
                            ? t('chat.editMessagePlaceholder', 'Edit message...')
                          : isConversationPending
                            ? t('chat.loadingConversation', 'Restoring conversation...')
                          : isModeProjectWorkspaceMissing
                            ? workspaceState.kind === 'noProjectAvailable'
                              ? t('project.emptyWorkspaceTitle', 'Ajoutez un projet pour commencer avec Macro.')
                              : t('project.noProjectSelectedTitle', 'Sélectionnez un projet pour continuer.')
                          : isArchitectPlanSelectionMissing
                            ? missingArchitectPlanMessage
                          : isImplementTaskSelectionMissing
                            ? t('implement.selectTaskToStart', 'Select a task to start implementation.')
                          : isConversationArchivePending
                            ? t('chat.loadingConversation', 'Restoring conversation...')
                          : isSelectedConversationArchived
                            ? t(
                                'chat.archivedConversationPlaceholder',
                                'Restore this conversation to continue.'
                              )
                          : isSelectedConversationHeld
                            ? t('chat.admission.readOnlyPlaceholder', 'This conversation is read-only.')
                          : isSelectedTaskDependencyBlocked
                            ? t(
                                'implement.taskBlockedComposerPlaceholder',
                                'Task blocked until prerequisites are completed'
                              )
                          : isImplementComposerInKickoffMode
                            ? t('implement.executionNotesPlaceholder', 'Optional guidance for this task kickoff')
                            : !selectedProviderId || !selectedModelId
                              ? t('chat.selectProvider')
                              : libraryMode && libraryVersionNumber !== null && !isComposerDisabled
                                ? agsdlT("agsdl.library.messageDraft")
                                : t('chat.typeMessage')
                        }
                        onTextChange={(text, origin) => {
                          if (origin !== 'programmatic' && composerError) {
                            clearComposerSubmissionError(composerDraftContextKey);
                            clearConversationRuntimeError(selectedConversationId ?? '');
                            clearLastError();
                          }
                          const pendingPromptHistoryText = pendingPromptHistoryTextRef.current;
                          const isPromptHistoryText = pendingPromptHistoryText === text;
                          if (pendingPromptHistoryText !== null) {
                            pendingPromptHistoryTextRef.current = null;
                          }
                          setInputValue(text);
                          if (!isPromptHistoryText && promptHistoryIndex !== null) {
                            resetPromptHistoryNavigation();
                          }
                        }}
                        onSend={handleSend}
                        onPromptHistory={
                          !composerEditSession &&
                          !goalComposerEditSession &&
                          promptHistoryNavigationMode === 'contextual_arrows'
                            ? navigatePromptHistory
                            : undefined
                        }
                      />
                    </Suspense>
                  </div>
                  {showSpeechRecordingBar && (
                    <SpeechRecordingBar
                      phase={speechDictation.phase as 'recording' | 'transcribing'}
                      completion={speechDictation.completion}
                      elapsedSeconds={speechDictation.elapsedSeconds}
                      getAudioLevel={speechDictation.getAudioLevel}
                      recordingLabel={t('speech.recording.active', 'Recording')}
                      transcribingLabel={t('speech.button.transcribing', 'Audio sent · Transcribing')}
                      stopLabel={t('speech.recording.stopAndInsert', 'Stop and insert transcription')}
                      sendLabel={t('speech.recording.stopAndSend', 'Stop, transcribe and send')}
                      cancelLabel={t('common.cancel', 'Cancel')}
                      onCancel={() => {
                        speechDictation.cancel();
                        window.requestAnimationFrame(() => composerEditorRef.current?.focus());
                      }}
                      onStop={() => {
                        void speechDictation.finish('insert');
                      }}
                      onSend={() => {
                        void speechDictation.finish('send');
                      }}
                    />
                  )}
                  {composerEditSession && !isStreaming && !showSpeechRecordingBar && (
                    <button
                      type="button"
                      onClick={handleEditCancel}
                      data-tour-id="chat-edit-cancel-button"
                      aria-label={t('common.cancel')}
                      title={t('common.cancel')}
                      className="flex h-9 min-w-[2.375rem] items-center justify-center rounded-lg bg-muted px-3 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <Icon name="x" size={14} />
                    </button>
                  )}
                  {isStreaming && !showSpeechRecordingBar && (
                    <button
                      type="button"
                      onClick={handleStopStreaming}
                      data-tour-id="chat-stop-button"
                      aria-label={t('chat.stop', 'Stop')}
                      title={t('chat.stopQueueDescription', 'Stops the current response and pauses queued messages. Queued messages are retained.')}
                      className="rounded-lg bg-red-500 hover:bg-red-600 text-white px-3 h-9 flex items-center gap-2"
                    >
                      <Icon name="square" size={14} />
                      <span className="text-xs">{t('chat.stop')}</span>
                    </button>
                  )}
                  {!showSpeechRecordingBar ? (
                    <>
                      {!isStreaming && (
                        <SpeechDictationButton
                          phase={speechDictation.phase}
                          elapsedSeconds={speechDictation.elapsedSeconds}
                          disabled={isComposerDisabled}
                          label={t('speech.button.start', 'Start dictation')}
                          recordingLabel={t('speech.button.stop', 'Stop dictation')}
                          transcribingLabel={t('speech.button.transcribing', 'Transcribing')}
                          onToggle={() => {
                            void speechDictation.toggle();
                          }}
                        />
                      )}
                      <button
                        type="button"
                        onClick={handleSend}
                        data-tour-id="chat-send-button"
                        aria-label={isStreaming
                          ? t('chat.sendDuringActiveTurn', 'Send during active turn')
                          : sendLabel}
                        title={isStreaming
                          ? `${activeTurnSendBehavior === 'steer'
                            ? t('chat.steerActiveTurn', 'Steer active turn')
                            : t('chat.queueNextTurn', 'Queue for next turn')}. ${t('chat.secondaryAction', 'Alternate action')}: ${formatBindingForDisplay(secondarySendBinding)}`
                          : sendLabel}
                        disabled={speechDictation.isBusy || !canSend || !selectedProviderId || !selectedModelId || isComposerDisabled}
                        className={cn(
                          'rounded-lg px-3 h-9 flex items-center transition-colors',
                          speechDictation.isBusy || !canSend || !selectedProviderId || !selectedModelId || isComposerDisabled
                            ? 'bg-muted text-muted-foreground cursor-not-allowed'
                            : 'bg-primary hover:bg-primary/90 text-primary-foreground'
                        )}
                      >
                        <Icon name={composerEditSession ? 'check' : 'arrow-up'} size={14} />
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </footer>
      </div>

      {pendingReplayConfirmation && (
        <Suspense fallback={null}>
          <AgentCodeReplayConfirmModal
            pendingReplayConfirmation={pendingReplayConfirmation}
            isSubmitting={isReplayConfirmationSubmitting}
            onCancel={cancelReplayConfirmation}
            onConfirm={() => {
              void confirmReplayConfirmation();
            }}
          />
        </Suspense>
      )}

      {executionGraphTask && (
        <Suspense fallback={null}>
          <TaskExecutionGraphDialog
            task={executionGraphTask}
            onClose={() => setExecutionGraphTask(null)}
          />
        </Suspense>
      )}

      {previewImage && (
        <Suspense fallback={null}>
          <ImagePreviewModal
            isOpen
            image={previewImage.image}
            onClose={() => setPreviewImage(null)}
          />
        </Suspense>
      )}
      {transferPorts && selectedConversationId && currentConversation && (
        <Suspense fallback={null}>
          <TransferConversationDialog key={selectedConversationId} ports={transferPorts} source={{ id: selectedConversationId, title: currentConversation.title, providerId: currentConversation.provider_id ?? null, modelId: currentConversation.model_id ?? null }} send={(target, selection) => macroPilotRuntime.sendConversation(selectedConversationId, target, selection)} onClose={() => setTransferPorts(null)} onTransferred={() => { setTransferPorts(null); notify.success(t('chat.transfer.done')); }} />
        </Suspense>
      )}
      {archiveReaderOpen && selectedConversationId && (
        <Suspense fallback={null}>
          <ArchiveReaderDialog key={selectedConversationId} conversationId={selectedConversationId} onClose={() => setArchiveReaderOpen(false)} />
        </Suspense>
      )}

      {mode === 'Architect' &&
        architectPlanNamingRecovery?.stage === 'manual' && (
          <Suspense fallback={null}>
            <PlanFormModal
              initialValue=""
              isCanonicalPlan
              title={t(
                'architect.planNamingRecovery.manualTitle',
                'Name This Plan'
              )}
              description={t(
                'architect.planNamingRecovery.manualDescription',
                'Enter the plan name you want to use for this conversation.'
              )}
              confirmLabel={t(
                'architect.planNamingRecovery.saveManualName',
                'Save plan name'
              )}
              cancelLabel={t('common.cancel', 'Cancel')}
              requireValue
              placeholder={t(
                'architect.planNamingRecovery.manualPlaceholder',
                'e.g. Checkout Recovery Refresh'
              )}
              isLoading={architectPlanNamingRecovery.isSubmitting}
              error={architectPlanNamingRecovery.error}
              onConfirm={(value) => {
                void submitArchitectPlanManualName(value);
              }}
              onClose={dismissArchitectPlanNamingRecovery}
            />
          </Suspense>
        )}
    </main>
  );
};

// Performance: Memoize to prevent re-renders when parent updates
const MemoizedChatZone = React.memo(ChatZone);

// Export both named and default for lazy loading compatibility
export default MemoizedChatZone;
