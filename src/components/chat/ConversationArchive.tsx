import type { ConsumerReaderPorts } from '../../services/macroPilot/consumerReader';
import { ArrowRightLeft, Laptop, Monitor } from 'lucide-react';
import { useConnectedWorkspace, RemoteConversationItem, RemoteCatalogActions, type RemoteRow } from '../connect/ConnectedWorkspace';
import { matchesLocalSearchQuery } from '../../services/localModeSearch';
import { persistConversationArchives } from '../../services/conversationManagementService';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ConversationRow, SearchHighlight } from './ConversationRow';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useChatStore } from '../../stores/useChatStore';
import { useCitationsStore } from '../../stores/useCitationsStore';
import { useConversationArchiveStore } from '../../stores/useConversationArchiveStore';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import { PREF_KEYS, savePreference } from '../../services/preferences';
import { SidebarMenu, sidebarMenuPosition, isSidebarTextInput, type SidebarMenuPosition } from '../ui/SidebarMenu';
import { Icon } from '../ui/Icon';
import { SearchBar } from '../ui/SearchBar';
import { ConfirmPromptModal } from '../ui/ConfirmPromptModal';
import { hasOpenDialog } from '../ui/dialogPresence';
import { notify } from '../ui/toastService';
import { cn } from '../../utils/cn';
import { formatDate } from '../../i18n/format';
import type { Conversation } from '../../types';
import { resolveRunningConversationIds } from '../../services/taskStatusPresentation';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import {
  areConversationIdSetsEqual,
  commitArchivedConversationMutation,
  filterConversationsByQuery,
  getArchiveViewConversations,
  getConversationMenuPosition,
  getChatOnlyConversations,
  normalizeConversationIdList,
  partitionPinnedConversations,
  pruneConversationIdSet,
} from './conversationArchiveState';
import { useVirtualList } from '../../hooks/useVirtualList';
import {
  buildConversationJsonExport,
  buildConversationMarkdownExport,
  getConversationExportBaseName,
} from '../../services/conversationExport';
import {
  searchMessages, isTauriAvailable,
  type MessageSearchResult,
} from '../../services/tauriIpc';

interface ConversationArchiveProps {
  className?: string;
}

export const resolveArchiveViewSelection = (params: {
  enteringArchive: boolean;
  conversations: Array<{ id: string }>;
  archivedIds: ReadonlySet<string>;
  previousActiveConversationId: string | null;
}): string | null => {
  if (params.enteringArchive) {
    return params.conversations.find((conversation) => params.archivedIds.has(conversation.id))?.id ?? null;
  }
  const previousActive = params.previousActiveConversationId
    ? params.conversations.find(
        (conversation) => conversation.id === params.previousActiveConversationId && !params.archivedIds.has(conversation.id)
      )
    : null;
  return previousActive?.id ?? params.conversations.find((conversation) => !params.archivedIds.has(conversation.id))?.id ?? null;
};

export const applyArchiveViewSelection = async (
  conversationId: string | null,
  selectConversation: (conversationId: string) => Promise<boolean>,
  clearSelectedConversation: () => void
): Promise<boolean> => {
  if (!conversationId) {
    clearSelectedConversation();
    return true;
  }
  return selectConversation(conversationId);
};

interface ConversationItemProps {
  conversation: Conversation;
  query?: string;
  matches?: number;
  isCurrentConversation: boolean;
  isRunning: boolean;
  isPinned: boolean;
  isArchivedView: boolean;
  onActivate: () => void;
  onPin: () => void;
  onTransfer?: () => void;
  onArchiveToggle: () => void;
  onDeleteComplete: (conversationId: string) => Promise<void>;
}

type ArchiveListRow =
  | RemoteRow
  | {
      kind: 'section';
      id: string;
      title: string;
      icon: 'pin' | 'clock';
    }
  | {
      kind: 'conversation';
      id: string;
      conversation: Conversation;
      isPinned: boolean;
    };

const removeConversationIdsFromSet = (
  current: ReadonlySet<string>,
  idsToRemove: ReadonlySet<string>
): Set<string> => new Set([...current].filter((conversationId) => !idsToRemove.has(conversationId)));

export const ConversationItem: React.FC<ConversationItemProps> = ({
  conversation,
  query,
  matches,
  isCurrentConversation,
  isRunning,
  isPinned,
  isArchivedView,
  onActivate,
  onPin,
  onTransfer,
  onArchiveToggle,
  onDeleteComplete,
}) => {
  const { t } = useTranslation();
  const [showMenu, setShowMenu] = useState(false);
  const [menuPointerPosition, setMenuPointerPosition] = useState<SidebarMenuPosition | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 });
  const [returnFocusAfterDialog, setReturnFocusAfterDialog] = useState(false);

  useEffect(() => {
    if (!returnFocusAfterDialog) return;
    const restore = () => {
      if (hasOpenDialog()) return;
      // Dialog may have saved a menu button that was removed when it opened.
      // Only repair that lost focus; leave another dialog's or control's focus alone.
      if (document.activeElement === document.body || !document.activeElement?.isConnected) {
        const trigger = menuTriggerRef.current;
        // The portal can disappear before Dialog releases the inert background.
        if (trigger?.closest('[inert]')) return;
        trigger?.focus();
      }
      setReturnFocusAfterDialog(false);
    };
    const observer = new MutationObserver(restore);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert'] });
    restore();
    return () => observer.disconnect();
  }, [returnFocusAfterDialog]);

  useLayoutEffect(() => {
    if (!showMenu) return;
    const trigger = menuTriggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    setMenuPosition(getConversationMenuPosition(
      trigger.getBoundingClientRect(),
      { width: menu.offsetWidth, height: menu.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    ));
    const close = () => setShowMenu(false);
    let menuHadFocus = menu.contains(document.activeElement);
    const closeForDialog = () => {
      if (!hasOpenDialog()) return;
      if (menuHadFocus) setReturnFocusAfterDialog(true);
      close();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (hasOpenDialog()) closeForDialog();
      else menuHadFocus = event.target instanceof Node && menu.contains(event.target);
    };
    const dialogObserver = new MutationObserver(closeForDialog);
    dialogObserver.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('focusin', onFocusIn);
    closeForDialog();
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || hasOpenDialog()) return;
      event.preventDefault();
      setShowMenu(false);
      trigger.focus();
    };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      dialogObserver.disconnect();
      document.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showMenu]);
  const [renameStatus, setRenameStatus] = useState<'closed' | 'editing' | 'saving' | 'failed'>('closed');
  const renameInFlight = useRef(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const {
    renameConversation,
    deleteConversation,
    ensureMessagesLoaded,
    getConversationMessages,
    getMessageImages,
  } = useChatStore(useShallow((state) => ({
    renameConversation: state.renameConversation,
    deleteConversation: state.deleteConversation,
    ensureMessagesLoaded: state.ensureMessagesLoaded,
    getConversationMessages: state.getConversationMessages,
    getMessageImages: state.getMessageImages,
  })));
  const hydrateConversationCitations = useCitationsStore(
    (state) => state.hydrateConversationCitations,
  );
  const ensureConversationCitationContentsLoaded = useCitationsStore(
    (state) => state.ensureConversationCitationContentsLoaded,
  );

  const handleRename = async (newTitle?: string) => {
    if (renameInFlight.current) return;
    if (!newTitle || newTitle === conversation.title) {
      setRenameStatus('closed');
      return;
    }
    renameInFlight.current = true;
    setRenameStatus('saving');
    try {
      await renameConversation(conversation.id, newTitle);
      setRenameStatus('closed');
    } catch {
      setRenameStatus('failed');
    } finally {
      renameInFlight.current = false;
    }
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    try {
      await deleteConversation(conversation.id, { mode: 'chat' });
      await onDeleteComplete(conversation.id);
      setDeleteError(null);
      setIsDeleteOpen(false);
    } catch (error) {
      setDeleteError(
        error instanceof Error ? error.message : t('chat.deleteConversationError', 'Deletion failed.')
      );
    } finally {
      setIsDeleting(false);
    }
  };

  const handleExport = async (format: 'json' | 'markdown') => {
    try {
      await ensureMessagesLoaded(conversation.id);
      await hydrateConversationCitations(conversation.id, { throwOnError: true });
      const citations = await ensureConversationCitationContentsLoaded(conversation.id, undefined, { throwOnError: true });
      const messages = getConversationMessages(conversation.id);
      const exportData = { conversation, citations, exportedAt: new Date().toISOString() };
      const blob = format === 'json'
        ? await buildConversationJsonExport({ ...exportData, messages }, getMessageImages)
        : new Blob([buildConversationMarkdownExport({
            ...exportData,
            messages: messages.map(message => ({ ...message, images: getMessageImages(message.id) })),
          })], { type: 'text/markdown;charset=utf-8' });
      const extension = format === 'json' ? 'json' : 'md';
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${getConversationExportBaseName(conversation.title)}_export.${extension}`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      setShowMenu(false);
    } catch (error) {
      notify.error(t('chat.exportConversationFailed', 'Unable to export the conversation.'), {
        description: error instanceof Error ? error.message : undefined,
      });
    }
  };

  const archiveActionLabel = isArchivedView ? t('common.restore', 'Restore') : t('common.archive', 'Archive');
  const archiveActionIcon = isArchivedView ? 'rotate-ccw' : 'archive';

  return (
    <>
      <ConversationRow
        title={conversation.title}
        description={conversation.description}
        updatedAt={conversation.updated_at}
        messageCount={conversation.message_count}
        selected={isCurrentConversation}
        pinned={isPinned}
        unread={conversation.is_unread}
        status={isRunning ? { state: 'running', label: t('settings.connectReader.attention.generating') } : undefined}
        query={query}
        matches={matches}
        onActivate={onActivate}
        onContextMenu={event => {
          if (isDeleting) return;
          setMenuPointerPosition(sidebarMenuPosition(event));
          setShowMenu(true);
        }}
        actions={
          <button
            ref={menuTriggerRef}
            type="button"
            onClick={() => {
              setMenuPointerPosition(null);
              setShowMenu((current) => !current);
            }}
            disabled={isDeleting}
            aria-expanded={showMenu} aria-haspopup="menu"
            className="absolute bottom-1.5 right-2 flex size-6 items-center justify-center rounded opacity-0 transition-opacity hover:bg-muted group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100"
            aria-label={t('chat.conversationActions', 'Conversation actions')}
          >
            <Icon name="more-vertical" size={12} className="text-muted-foreground" />
          </button>
        }
      />
      {showMenu && (
          <SidebarMenu menuRef={menuRef} position={menuPointerPosition ?? menuPosition} triggerRef={menuTriggerRef}
            onClose={() => setShowMenu(false)} aria-label={t('chat.conversationActions', 'Conversation actions')}
            data-conversation-actions-menu className="w-52">
            <button
              role="menuitem"
              type="button"
              onClick={() => {
                if (isDeleting) return;
                onPin();
                setShowMenu(false);
              }}
              disabled={isDeleting}
              className="w-full rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent flex items-center gap-2"
            >
              <Icon name="pin" size={12} />
              {isPinned ? t('chat.unpinConversation', 'Unpin') : t('chat.pinConversation', 'Pin')}
            </button>
            <button
              role="menuitem"
              type="button"
              onClick={() => {
                if (isDeleting) return;
                setShowMenu(false);
                setRenameStatus('editing');
              }}
              disabled={isDeleting}
              className="w-full rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent flex items-center gap-2"
            >
              <Icon name="edit" size={12} />
              {t('common.rename', 'Rename')}
            </button>
            {onTransfer && <button role="menuitem" type="button" disabled={isDeleting}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent"
              onClick={() => { setShowMenu(false); onTransfer(); }}>
              <ArrowRightLeft size={12} aria-hidden />
              {t('chat.transfer.title')}
            </button>}
            <button
              role="menuitem"
              type="button"
              onClick={() => void handleExport('json')}
              disabled={isDeleting}
              className="w-full rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent flex items-center gap-2"
            >
              <Icon name="download" size={12} />
              {t('chat.exportJson', 'Export JSON')}
            </button>
            <button
              role="menuitem"
              type="button"
              onClick={() => void handleExport('markdown')}
              disabled={isDeleting}
              className="w-full rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent flex items-center gap-2"
            >
              <Icon name="file-text" size={12} />
              {t('chat.exportMarkdown', 'Export Markdown')}
            </button>
            <button
              role="menuitem"
              type="button"
              onClick={() => {
                if (isDeleting) return;
                setShowMenu(false);
                void onArchiveToggle();
              }}
              disabled={isDeleting}
              className="w-full rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent flex items-center gap-2"
            >
              <Icon name={archiveActionIcon} size={12} />
              {archiveActionLabel}
            </button>
            <button
              role="menuitem"
              type="button"
              onClick={() => {
                if (isDeleting) return;
                setShowMenu(false);
                setDeleteError(null);
                setIsDeleteOpen(true);
              }}
              disabled={isDeleting}
              className="w-full rounded px-2 py-1.5 text-left text-xs text-red-500 hover:bg-red-500/10 flex items-center gap-2"
            >
              <Icon name="trash" size={12} />
              {t('common.delete', 'Delete')}
            </button>
          </SidebarMenu>
      )}

      <ConfirmPromptModal
        isOpen={renameStatus !== 'closed'}
        isSubmitting={renameStatus === 'saving'}
        returnFocusRef={menuTriggerRef}
        title={t('chat.renameConversationTitle', 'Rename conversation')}
        description={t('chat.renameConversationDescription', 'Choose a new title for this conversation.')}
        confirmLabel={t('common.rename', 'Rename')}
        cancelLabel={t('common.cancel', 'Cancel')}
        initialValue={conversation.title}
        inputPlaceholder={t('chat.conversationName', 'Conversation name')}
        requireInput
        onCancel={() => setRenameStatus('closed')}
        onConfirm={(value) => {
          void handleRename(value);
        }}
      >
        {renameStatus === 'failed' && (
          <p role="alert" className="text-sm text-destructive">
            {t('chat.renameConversationFailed', 'Failed to rename conversation. Please try again.')}
          </p>
        )}
      </ConfirmPromptModal>

      <ConfirmPromptModal
        isOpen={isDeleteOpen}
        title={t('chat.deleteConversationTitle', 'Delete conversation')}
        description={deleteError || t('chat.deleteConversationConfirm', 'Are you sure you want to delete this conversation?')}
        confirmLabel={isDeleting ? t('chat.deletingConversation', 'Deleting...') : t('common.delete', 'Delete')}
        cancelLabel={t('common.cancel', 'Cancel')}
        confirmVariant="error"
        initialValue=""
        onCancel={() => setIsDeleteOpen(false)}
        isSubmitting={isDeleting}
        onConfirm={() => {
          void handleDelete();
        }}
      />
    </>
  );
};

const TransferConversationDialog = React.lazy(() =>
  import('../connect/TransferConversationDialog').then((module) => ({ default: module.TransferConversationDialog })),
);

function canTransfer(conversation: Conversation) {
  return conversation.scope_mode === 'Chat' && !conversation.project_id && !conversation.group_id && !conversation.task_id;
}

const OldConversationsDialog = React.lazy(() => import('./OldConversationsDialog'));

export const ConversationArchive: React.FC<ConversationArchiveProps> = ({ className }) => {
  const remote = useConnectedWorkspace();
  const returnLocal = remote?.local;
  const inRemoteChat = Boolean(remote?.active || remote?.creating);
  const [destinationMenu, setDestinationMenu] = useState<SidebarMenuPosition | null>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const [panelMenuPosition, setPanelMenuPosition] = useState<SidebarMenuPosition | null>(null);
  const [showOldConversations, setShowOldConversations] = useState(false);
  const { t } = useTranslation();
  const {
    conversations,
    conversationRuntimeById,
    conversationCompactionStatusById,
    selectedConversationId,
    selectConversation,
    clearSelectedConversation,
    createConversation,
    togglePinConversation,
    discardComposerDraftForConversation,
  } = useChatStore(useShallow((state) => ({
    conversations: state.conversations,
    conversationRuntimeById: state.conversationRuntimeById,
    conversationCompactionStatusById: state.conversationCompactionStatusById,
    selectedConversationId: state.selectedConversationId,
    selectConversation: state.selectConversation,
    clearSelectedConversation: state.clearSelectedConversation,
    createConversation: state.createConversation,
    togglePinConversation: state.togglePinConversation,
    discardComposerDraftForConversation: state.discardComposerDraftForConversation,
  })));

  const [transfer, setTransfer] = useState<{ id: string; ports: ConsumerReaderPorts } | null>(null);
  const source = transfer && remote?.transferPorts === transfer.ports
    ? conversations.find(c => c.id === transfer.id && canTransfer(c)) : undefined;
  useEffect(() => { if (!source && transfer) setTransfer(null); }, [source, transfer]);
  const hasOldConversations = conversations.some(conversation => conversation.scope_mode === 'Implement');
  const [searchQuery, setSearchQuery] = useState('');
  const [focusedSearchMessageId, setFocusedSearchMessageId] = useState<string | null>(null);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [messageSearchResults, setMessageSearchResults] = useState<MessageSearchResult[]>([]);
  const [messageSearchNextOffset, setMessageSearchNextOffset] = useState<number | null>(null);
  const [isMessageSearchLoading, setIsMessageSearchLoading] = useState(false);
  const [messageSearchError, setMessageSearchError] = useState<string | null>(null);
  const messageSearchRequestRef = useRef(0);
  const messageActivationRef = useRef(0);
  const archivedIds = useConversationArchiveStore((state) => state.archivedConversationIds);
  const hydrateArchivedConversationIds = useConversationArchiveStore(
    (state) => state.hydrateArchivedConversationIds
  );
  const archiveHydrationError = useConversationArchiveStore(
    (state) => state.archiveHydrationError
  );
  const isArchiveHydrated = useConversationArchiveStore((state) => state.isArchiveHydrated);
  const showArchived = useViewFilterStore((state) => state.chat.showArchived);
  const areViewFiltersHydrated = useViewFilterStore((state) => state.isHydrated);
  const setChatShowArchived = useViewFilterStore((state) => state.setChatShowArchived);
  const [isArchiveViewSwitching, setIsArchiveViewSwitching] = useState(false);
  const replaceSharedArchivedConversationIds = useConversationArchiveStore(
    (state) => state.replaceArchivedConversationIds
  );
  const previousActiveConversationIdRef = useRef<string | null>(null);
  const archiveMutationVersionRef = useRef(0);
  // Selection publishes its id before async restoration finishes. Reconcile only
  // after the archive workflow has committed its view and selection together.
  const archiveSelectionPendingRef = useRef(0);
  const [archiveSelectionVersion, setArchiveSelectionVersion] = useState(0);
  const archivePersistenceRef = useRef<Promise<void>>(Promise.resolve());
  const archivedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    void hydrateArchivedConversationIds();
  }, [hydrateArchivedConversationIds]);

  useEffect(() => {
    if (!archiveHydrationError) {
      return;
    }
    notify.error(
      t('chat.archivePreferenceLoadFailed', 'Unable to load archived conversations.'),
      {
        description:
          archiveHydrationError instanceof Error
            ? archiveHydrationError.message
            : undefined,
      }
    );
  }, [archiveHydrationError, t]);

  useEffect(() => {
    archivedIdsRef.current = new Set(archivedIds);
  }, [archivedIds]);

  const persistArchivedConversationIds = useCallback(
    async (nextArchivedIds: Set<string>, operation: 'save' | 'cleanup' = 'save'): Promise<boolean> => {
      const write = archivePersistenceRef.current
        .catch(() => undefined)
        .then(() =>
          savePreference(PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS, Array.from(nextArchivedIds))
        );
      archivePersistenceRef.current = write.catch(() => undefined);

      try {
        await write;
        return true;
      } catch (error) {
        if (operation === 'cleanup') {
          notify.warning(t('chat.archiveCleanupFailed'), { duration: Infinity });
          return false;
        }
        notify.error(
          t('chat.archivePreferenceSaveFailed', 'Unable to save archived conversations.'),
          { description: error instanceof Error ? error.message : undefined }
        );
        return false;
      }
    },
    [t]
  );

  const chatConversations = useMemo(
    () => getChatOnlyConversations(conversations),
    [conversations]
  );
  const runningConversationIds = useMemo(
    () =>
      resolveRunningConversationIds(
        conversationRuntimeById,
        conversationCompactionStatusById
      ),
    [conversationCompactionStatusById, conversationRuntimeById]
  );
  const chatConversationIds = useMemo(
    () => chatConversations.map((conversation) => conversation.id),
    [chatConversations]
  );
  const runMessageSearch = useCallback(async (
    query: string,
    conversationIds: string[],
    offset: number,
    append: boolean,
  ) => {
    const requestId = ++messageSearchRequestRef.current;
    setIsMessageSearchLoading(true);
    setMessageSearchError(null);
    try {
      const page = await searchMessages({ query, conversationIds, offset, limit: 25 });
      if (requestId !== messageSearchRequestRef.current) return;
      setMessageSearchResults((current) => append ? [...current, ...page.results] : page.results);
      setMessageSearchNextOffset(page.nextOffset);
    } catch (error) {
      if (requestId !== messageSearchRequestRef.current) return;
      if (!append) {
        setMessageSearchResults([]);
        setMessageSearchNextOffset(null);
      }
      setMessageSearchError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestId === messageSearchRequestRef.current) setIsMessageSearchLoading(false);
    }
  }, []);

  const messageSearchScope = useMemo(
    () => JSON.stringify(chatConversations
      .filter((conversation) => archivedIds.has(conversation.id) === showArchived)
      .map((conversation) => conversation.id)
      .sort()),
    [archivedIds, chatConversations, showArchived],
  );
  const searchableConversationIds = useMemo(
    () => JSON.parse(messageSearchScope) as string[],
    [messageSearchScope],
  );

  useLayoutEffect(() => {
    messageSearchRequestRef.current += 1;
    setMessageSearchResults([]);
    setFocusedSearchMessageId(null);
    setMessageSearchNextOffset(null);
    setMessageSearchError(null);
    const query = searchQuery.trim();
    const canSearch = query.length >= 2 && searchableConversationIds.length > 0 && isTauriAvailable();
    setIsMessageSearchLoading(canSearch);
    if (!canSearch) {
      return;
    }
    const timeout = window.setTimeout(() => {
      void runMessageSearch(query, searchableConversationIds, 0, false);
    }, 180);
    return () => {
      window.clearTimeout(timeout);
      messageSearchRequestRef.current += 1;
      messageActivationRef.current += 1;
    };
  }, [runMessageSearch, searchQuery, searchableConversationIds]);

  const searching = searchQuery.trim().length >= 2;
  const messageSearchGroups = useMemo(() => {
    const groups = new Map<string, MessageSearchResult[]>();
    if (!searching) return groups;
    for (const result of messageSearchResults) {
      const group = groups.get(result.conversationId);
      if (!group) groups.set(result.conversationId, [result]);
      else if (!group.some(item => item.messageId === result.messageId)) group.push(result);
    }
    return groups;
  }, [messageSearchResults, searching]);

  const activateMessageSearchResult = useCallback(async (result: MessageSearchResult) => {
    returnLocal?.();
    const activation = ++messageActivationRef.current;
    if (!(await selectConversation(result.conversationId))) return;
    if (activation !== messageActivationRef.current) return;
    setFocusedSearchMessageId(result.messageId);
    window.requestAnimationFrame(() => {
      if (activation !== messageActivationRef.current) return;
      window.requestAnimationFrame(() => {
        if (activation !== messageActivationRef.current) return;
        window.dispatchEvent(new CustomEvent('macro:focus-message', {
          detail: { messageId: result.messageId },
        }));
      });
    });
  }, [returnLocal, selectConversation]);

  useEffect(() => {
    const nextArchivedIds = pruneConversationIdSet(archivedIdsRef.current, chatConversationIds);
    if (!areConversationIdSetsEqual(archivedIdsRef.current, nextArchivedIds)) {
      archivedIdsRef.current = nextArchivedIds;
      replaceSharedArchivedConversationIds(nextArchivedIds);
    }
  }, [chatConversationIds, replaceSharedArchivedConversationIds]);

  const archiveSourceConversations = useMemo(
    () => getArchiveViewConversations(chatConversations, archivedIds, showArchived),
    [archivedIds, chatConversations, showArchived]
  );

  useEffect(() => {
    if (inRemoteChat || !areViewFiltersHydrated || !isArchiveHydrated || isArchiveViewSwitching || archiveSelectionPendingRef.current > 0) return;
    const selectionMatchesView = selectedConversationId
      ? archivedIds.has(selectedConversationId) === showArchived
      : archiveSourceConversations.length === 0;
    if (selectionMatchesView) return;

    const nextConversationId = resolveArchiveViewSelection({
      enteringArchive: showArchived,
      conversations: chatConversations,
      archivedIds,
      previousActiveConversationId: previousActiveConversationIdRef.current,
    });
    void applyArchiveViewSelection(
      nextConversationId,
      selectConversation,
      clearSelectedConversation,
    );
  }, [
    archiveSourceConversations.length,
    inRemoteChat,
    archiveSelectionVersion,
    archivedIds,
    areViewFiltersHydrated,
    chatConversations,
    clearSelectedConversation,
    isArchiveHydrated,
    isArchiveViewSwitching,
    selectConversation,
    selectedConversationId,
    showArchived,
  ]);
  const pinnedIds = useMemo(
    () =>
      new Set(
        chatConversations
          .filter((conversation) => conversation.is_pinned)
          .map((conversation) => conversation.id),
      ),
    [chatConversations],
  );
  const filteredConversations = useMemo(
    () => filterConversationsByQuery(archiveSourceConversations, searchQuery, messageSearchGroups),
    [archiveSourceConversations, searchQuery, messageSearchGroups]
  );

  const { pinnedConversations, regularConversations } = useMemo(
    () => partitionPinnedConversations(filteredConversations, pinnedIds),
    [filteredConversations, pinnedIds]
  );
  const remoteRows = useMemo(() => (remote?.rows ?? []).filter(({ card, panel }) =>
    matchesLocalSearchQuery(searchQuery, [card.title, card.description, panel.label])
  ), [remote?.rows, searchQuery]);
  const archiveRows = useMemo<ArchiveListRow[]>(() => {
    const rows: ArchiveListRow[] = [];
    // Only the presentation is merged. Local actions never receive a remote ID.
    for (const pinned of [true, false]) {
      const local = pinned ? pinnedConversations : regularConversations;
      const connected = remoteRows.filter(row => row.card.pinned === pinned);
      if (!local.length && !connected.length) continue;
      if (!searching && (pinned || rows.length)) rows.push({
        kind: 'section', id: pinned ? 'section:pinned' : 'section:recent',
        title: pinned ? t('chat.pinned', 'Pinned') : t('chat.recent', 'Recent'),
        icon: pinned ? 'pin' : 'clock',
      });
      const items = local.map(conversation => ({
        kind: 'conversation' as const, id: `conversation:${conversation.id}`, conversation, isPinned: pinned,
      }));
      const combined = [...items, ...connected];
      const time = (item: typeof combined[number]) =>
        Date.parse(item.kind === 'remote' ? item.card.updated_at : item.conversation.updated_at);
      if (connected.length) combined.sort((a, b) => time(b) - time(a));
      rows.push(...combined);
    }
    return rows;
  }, [pinnedConversations, regularConversations, remoteRows, searching, t]);
  const {
    parentRef: archiveListRef,
    virtualItems: archiveVirtualItems,
    totalSize: archiveListTotalSize,
    measureElement: measureArchiveRow,
  } = useVirtualList({
    items: archiveRows,
    // Incoming pages can move a mounted row without triggering a new measurement.
    getItemKey: row => row.id,
    preserveVisibleRow: true,
    estimateSize: index => archiveRows[index].kind === 'section' ? 20 : 62,
    overscan: 8,
    dynamicHeight: true,
    gap: 8,
  });

  useLayoutEffect(() => {
    // A changed filter starts a new list. Background arrivals keep the visible anchor.
    if (archiveListRef.current) archiveListRef.current.scrollTop = 0;
  }, [archiveListRef, searchQuery, showArchived]);

  const togglePin = useCallback(async (conversationId: string) => {
    try {
      await togglePinConversation(conversationId);
    } catch (error) {
      notify.error(t('chat.pinConversationFailed', 'Unable to update the pinned conversation.'), {
        description: error instanceof Error ? error.message : undefined,
      });
    }
  }, [t, togglePinConversation]);

  const applyConversationArchiveState = useCallback(
    async (conversationIds: string[], shouldArchive: boolean): Promise<boolean> => {
      const normalizedIds = normalizeConversationIdList(conversationIds);
      if (normalizedIds.length === 0) {
        return false;
      }

      const idsToUpdate = new Set(normalizedIds);
      archiveMutationVersionRef.current += 1;
      const mutationVersion = archiveMutationVersionRef.current;
      const nativeArchive = isTauriAvailable();
      let archiveWriteCommitted = false;
      const previousArchivedIds = archivedIdsRef.current;
      const nextArchivedIds = new Set(previousArchivedIds);
      normalizedIds.forEach((conversationId) => {
        if (shouldArchive) {
          nextArchivedIds.add(conversationId);
          return;
        }
        nextArchivedIds.delete(conversationId);
      });
      if (areConversationIdSetsEqual(previousArchivedIds, nextArchivedIds)) {
        return false;
      }

      archiveSelectionPendingRef.current += 1;
      archivedIdsRef.current = nextArchivedIds;
      replaceSharedArchivedConversationIds(nextArchivedIds);

      try {
        return await commitArchivedConversationMutation({
          write: async () => {
            if (nativeArchive) {
              await persistConversationArchives(normalizedIds, shouldArchive);
            } else if (!(await persistArchivedConversationIds(nextArchivedIds))) {
              throw new Error('archive preference write failed');
            }
            archiveWriteCommitted = true;
          },
          onCommitted: async () => {
            const confirmation =
              shouldArchive
                ? normalizedIds.length === 1
                  ? t('chat.conversationArchived', 'Conversation archived')
                  : t('chat.conversationsArchived', '{{count}} conversations archived', {
                      count: normalizedIds.length,
                    })
                : normalizedIds.length === 1
                  ? t('chat.conversationRestored', 'Conversation restored')
                  : t('chat.conversationsRestored', '{{count}} conversations restored', {
                      count: normalizedIds.length,
                    });
            let refreshFailed = false;
            if (nativeArchive) {
              const refresh = () => useChatStore.getState().refreshConversationMetadata();
              try {
                await refresh();
              } catch {
                refreshFailed = true;
                notify.actionRequired(confirmation, {
                  tone: 'warning',
                  description: t('chat.archivePreferenceLoadFailed', 'Unable to load archived conversations.'),
                  actions: [{ label: t('common.refresh', 'Refresh'), onClick: refresh }],
                });
              }
            }
            // Every committed archive owns its draft cleanup, even when a newer
            // mutation now owns the selection and view.
            if (shouldArchive) {
              normalizedIds.forEach(discardComposerDraftForConversation);
            }
            if (archiveMutationVersionRef.current !== mutationVersion) return;
            const selectionUnchanged = useChatStore.getState().selectedConversationId === selectedConversationId;
            if (selectionUnchanged && shouldArchive && selectedConversationId && idsToUpdate.has(selectedConversationId)) {
              const fallbackConversation = chatConversations.find(
                (conversation) =>
                  conversation.id !== selectedConversationId && !nextArchivedIds.has(conversation.id),
              );
              if (fallbackConversation && !(await selectConversation(fallbackConversation.id))) {
                throw new Error('Unable to select the replacement conversation.');
              }
              if (!fallbackConversation) {
                clearSelectedConversation();
              }
            }
            if (selectionUnchanged && !shouldArchive && selectedConversationId && idsToUpdate.has(selectedConversationId)) {
              previousActiveConversationIdRef.current = selectedConversationId;
              setChatShowArchived(false);
            }
            if (!refreshFailed) notify.success(confirmation);
          },
          onFailure: async (error) => {
            if (
              !archiveWriteCommitted &&
              archiveMutationVersionRef.current === mutationVersion &&
              areConversationIdSetsEqual(archivedIdsRef.current, nextArchivedIds)
            ) {
              archivedIdsRef.current = previousArchivedIds;
              replaceSharedArchivedConversationIds(previousArchivedIds);
            }
            if (!(error instanceof Error && error.message === 'archive preference write failed')) {
              notify.error(t('chat.archiveConversationFailed', 'Unable to update the archived conversation.'), {
                description: error instanceof Error ? error.message : undefined,
              });
            }
          },
        });
      } finally {
        archiveSelectionPendingRef.current -= 1;
        setArchiveSelectionVersion((version) => version + 1);
      }
    },
    [
      chatConversations,
      persistArchivedConversationIds,
      replaceSharedArchivedConversationIds,
      selectConversation,
      clearSelectedConversation,
      discardComposerDraftForConversation,
      selectedConversationId,
      setChatShowArchived,
      t,
    ]
  );

  const handleConversationDeleted = useCallback(async (conversationId: string) => {
    const idsToRemove = new Set([conversationId]);

    archiveMutationVersionRef.current += 1;
    const previousArchivedIds = archivedIdsRef.current;
    // The list may have pruned the deleted row while deleteConversation was pending.
    if (!archivedIds.has(conversationId) && !previousArchivedIds.has(conversationId)) {
      return;
    }
    const nextArchivedIds = removeConversationIdsFromSet(previousArchivedIds, idsToRemove);
    archivedIdsRef.current = nextArchivedIds;
    replaceSharedArchivedConversationIds(nextArchivedIds);
    await persistArchivedConversationIds(nextArchivedIds, 'cleanup');
  }, [archivedIds, persistArchivedConversationIds, replaceSharedArchivedConversationIds]);

  const createLocalChat = useCallback(() => {
    returnLocal?.();
    if (showArchived) {
      setChatShowArchived(false);
    }
    void createConversation(t('chat.newConversation', 'New Conversation'), null, null);
  }, [createConversation, returnLocal, setChatShowArchived, showArchived, t]);

  const handleNewChat = () => {
    const rect = newButton.current?.getBoundingClientRect();
    if (!remote?.destinations?.length || !rect) return createLocalChat();
    setDestinationMenu({ top: rect.bottom + 5, left: rect.right, alignRight: true });
  };

  const handleToggleArchivedView = useCallback(async () => {
    if (isArchiveViewSwitching || archiveSelectionPendingRef.current > 0) {
      return;
    }
    archiveSelectionPendingRef.current += 1;
    setIsArchiveViewSwitching(true);
    try {
      if (!showArchived) {
        if (selectedConversationId && !archivedIds.has(selectedConversationId)) {
          previousActiveConversationIdRef.current = selectedConversationId;
        }
        const archivedConversationId = resolveArchiveViewSelection({
          enteringArchive: true,
          conversations: chatConversations,
          archivedIds,
          previousActiveConversationId: previousActiveConversationIdRef.current,
        });
        if (
          await applyArchiveViewSelection(
            archivedConversationId,
            selectConversation,
            clearSelectedConversation
          )
        ) {
          setChatShowArchived(true);
        }
        return;
      }

      const activeConversationId = resolveArchiveViewSelection({
        enteringArchive: false,
        conversations: chatConversations,
        archivedIds,
        previousActiveConversationId: previousActiveConversationIdRef.current,
      });
      if (
        await applyArchiveViewSelection(
          activeConversationId,
          selectConversation,
          clearSelectedConversation
        )
      ) {
        setChatShowArchived(false);
      }
    } catch (error) {
      notify.error(t('chat.archiveConversationFailed', 'Unable to update the archived conversation.'), {
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      archiveSelectionPendingRef.current -= 1;
      setArchiveSelectionVersion((version) => version + 1);
      setIsArchiveViewSwitching(false);
    }
  }, [
    archivedIds,
    chatConversations,
    clearSelectedConversation,
    isArchiveViewSwitching,
    selectConversation,
    selectedConversationId,
    showArchived,
    setChatShowArchived,
    t,
  ]);

  const hasNoActiveConversations = !showArchived && archiveSourceConversations.length === 0;
  const hasAnyChatConversations = chatConversations.length > 0;

  return (
    <>
      <aside
        className={cn('flex h-full w-full min-w-0 flex-col border-r border-border bg-card [container-type:inline-size]', className)}
        data-tour-id="chat-conversations-panel"
        onContextMenu={event => {
          if (isSidebarTextInput(event.target)) return;
          event.preventDefault(); event.stopPropagation(); setPanelMenuPosition(sidebarMenuPosition(event));
        }}
      >
        {panelMenuPosition && <SidebarMenu position={panelMenuPosition} onClose={() => setPanelMenuPosition(null)} aria-label={t('chat.conversations', 'Conversations')} className="w-52">
          <button role="menuitem" type="button" onClick={() => { setPanelMenuPosition(null); handleNewChat(); }} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent disabled:opacity-50"><Icon name="plus" size={12} />{t('chat.newChat', 'New Chat')}</button>
          <button role="menuitem" type="button" disabled={isArchiveViewSwitching} onClick={() => { setPanelMenuPosition(null); void handleToggleArchivedView(); }} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent disabled:opacity-50"><Icon name={showArchived ? 'message-circle' : 'archive'} size={12} />{showArchived ? t('chat.conversations', 'Conversations') : t('chat.archives', 'Archives')}</button>
        </SidebarMenu>}
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4 [@container(max-width:255px)]:px-2">
          {isSearchOpen ? (
            <SearchBar
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder={t('chat.searchConversations', 'Search conversations...')}
              className="h-8 min-w-0 flex-1 rounded-md py-1 focus-within:border-border focus-within:ring-0"
              showClear={false}
              inputAutoFocus
              data-tour-id="chat-conversation-search"
            />
          ) : (
            <h1 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground [@container(max-width:215px)]:text-xs">
              <Icon name="message-circle" size={16} className="shrink-0 text-primary [@container(max-width:255px)]:hidden" />
              <span className="truncate" title={t('chat.conversations', 'Conversations')}>{t('chat.conversations', 'Conversations')}</span>
            </h1>
          )}
          <div className="flex shrink-0 items-center gap-1 [@container(max-width:215px)]:gap-0">
            <PanelHeaderIconButton
              icon={isSearchOpen ? 'x' : 'search'}
              label={isSearchOpen
                ? t('common.close', 'Close')
                : t('chat.searchConversations', 'Search conversations...')}
              pressed={isSearchOpen}
              className={isSearchOpen ? 'h-8 w-8' : undefined}
              onClick={() => {
                if (isSearchOpen) setSearchQuery('');
                setIsSearchOpen((current) => !current);
              }}
              data-tour-id="chat-search-toggle"
            />
            {!isSearchOpen && (
              <>
            <PanelHeaderIconButton
              icon="archive"
              label={t('chat.archives', 'Archives')}
              pressed={showArchived}
              onClick={() => void handleToggleArchivedView()}
              isLoading={isArchiveViewSwitching}
              data-tour-id="chat-archive-toggle"
            />
            <PanelHeaderIconButton
              ref={newButton}
              aria-haspopup={remote?.destinations?.length ? 'menu' : undefined}
              aria-expanded={remote?.destinations?.length ? Boolean(destinationMenu) : undefined}
              icon="plus"
              label={t('chat.newChat', 'New Chat')}
              onClick={handleNewChat}
              data-tour-id="chat-new-conversation"
            />
            {destinationMenu && <SidebarMenu position={destinationMenu} triggerRef={newButton}
              aria-label={t('chat.transfer.chooseComputer')} onClose={() => setDestinationMenu(null)}>
              <button type="button" role="menuitem" className="flex w-full items-center gap-2 rounded px-2 py-2 hover:bg-accent"
                onClick={() => { setDestinationMenu(null); createLocalChat(); }}>
                <Laptop size={14} />{t('settings.connectReader.localComputer')}
              </button>
              {remote?.destinations?.map(panel => <button key={panel.key} type="button" role="menuitem"
                className="flex w-full items-center gap-2 rounded px-2 py-2 hover:bg-accent"
                onClick={() => { setDestinationMenu(null); setChatShowArchived(false); remote.startChat(panel.key); }}>
                <Monitor size={14} className="shrink-0" /><span className="truncate">{panel.label}</span>
              </button>)}
            </SidebarMenu>}
              </>
            )}
          </div>
        </div>

        <div ref={archiveListRef} className="min-h-0 flex-1 overflow-y-auto"
          data-tour-id={searching ? 'chat-message-search-results' : undefined}>
          {searching && (
            <div className="flex items-center justify-between gap-2 px-5 pt-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              <span>{t('chat.searchResults', 'Search results')}</span>
              <span className="tabular-nums">{archiveRows.length}</span>
            </div>
          )}
          {archiveRows.length > 0 ? (
            <div className="p-2">
              <div className="relative" style={{ height: archiveListTotalSize }}>
                {archiveVirtualItems.map((virtualRow) => {
                  const row = virtualRow.item;
                  const results = row.kind === 'conversation' ? messageSearchGroups.get(row.conversation.id) : undefined;
                  return (
                    <div
                      key={row.id}
                      ref={measureArchiveRow}
                      data-index={virtualRow.index}
                      data-search-conversation={searching ? row.id : undefined}
                      className="absolute left-0 top-0 w-full"
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      {row.kind === 'remote' ? <RemoteConversationItem row={row} query={searchQuery} /> : row.kind === 'section' ? (
                        <div className="flex items-center gap-2 px-2 mb-1">
                          <Icon
                            name={row.icon}
                            size={12}
                            className={row.icon === 'pin' ? 'text-primary' : 'text-muted-foreground'}
                          />
                          <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                            {row.title}
                          </span>
                        </div>
                      ) : (
                        <ConversationItem
                          conversation={row.conversation}
                          query={searchQuery}
                          matches={results?.length}
                          isCurrentConversation={!inRemoteChat && selectedConversationId === row.conversation.id}
                          isRunning={runningConversationIds.has(row.conversation.id)}
                          isPinned={row.isPinned}
                          isArchivedView={showArchived}
                          onActivate={() => { returnLocal?.(); void selectConversation(row.conversation.id); }}
                          onPin={() => void togglePin(row.conversation.id)}
                          onTransfer={remote?.transferPorts && canTransfer(row.conversation)
                            ? () => setTransfer({ id: row.conversation.id, ports: remote.transferPorts! }) : undefined}
                          onArchiveToggle={() => applyConversationArchiveState([row.conversation.id], !showArchived)}
                          onDeleteComplete={handleConversationDeleted}
                        />
                      )}
                      {results && results.length > 0 && (
                        <div className="ml-7 mt-1 space-y-0.5 border-l border-border pl-2">
                          {results.map((result) => {
                            const isFocused = focusedSearchMessageId === result.messageId && !inRemoteChat && selectedConversationId === result.conversationId;
                            return (
                              <button
                                key={result.messageId}
                                type="button"
                                onClick={() => void activateMessageSearchResult(result)}
                                aria-current={isFocused ? 'true' : undefined}
                                className={cn(
                                  'block w-full rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-inset',
                                  isFocused ? 'border-primary/25 bg-primary/10' : 'border-transparent hover:bg-accent',
                                )}
                                data-message-search-result={result.messageId}
                              >
                                <span className="mb-1 flex items-baseline justify-between gap-2 text-[11px] leading-4 text-muted-foreground">
                                  <span className="font-medium">{result.role === 'user' ? t('chat.searchYou', 'You') : 'Macro'}</span>
                                  <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/70">{formatDate(result.createdAt, { day: 'numeric', month: 'short' })}</span>
                                </span>
                                <span className="line-clamp-3 break-words text-xs leading-5 text-foreground/80">
                                  <SearchHighlight text={result.snippet} query={searchQuery} />
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : searching ? null : searchQuery.trim() ? (
            <div className="flex flex-col items-center justify-center h-48 text-center px-4">
              <Icon name="search" size={32} className="text-muted-foreground/50 mb-3" />
              <p className="text-sm text-muted-foreground">
                {showArchived
                  ? t('chat.noArchivedResults', 'No archived conversations found')
                  : t('chat.noResults', 'No conversations found')}
              </p>
            </div>
          ) : showArchived ? (
            <div className="flex flex-col items-center justify-center h-48 text-center px-4">
              <Icon name="archive" size={32} className="text-muted-foreground/50 mb-3" />
              <p className="text-sm text-muted-foreground">
                {t('chat.noArchivedConversations', 'No archived conversations')}
              </p>
            </div>
          ) : !hasAnyChatConversations ? (
            <div className="flex flex-col items-center justify-center h-48 text-center px-4">
              <Icon name="message-circle" size={32} className="text-muted-foreground/50 mb-3" />
              <button onClick={handleNewChat} className="text-xs text-primary hover:underline">
                {t('chat.startNew', 'Start a new conversation')}
              </button>
            </div>
          ) : hasNoActiveConversations ? (
            <div className="flex flex-col items-center justify-center h-48 text-center px-4">
              <Icon name="archive" size={32} className="text-muted-foreground/50 mb-3" />
              <p className="text-xs text-muted-foreground">
                {t('chat.noActiveConversationsDescription', 'Your conversations are currently in Archives.')}
              </p>
            </div>
          ) : null}
          {searching && <div className="px-2 pb-2">
            {isMessageSearchLoading && messageSearchGroups.size === 0 && (
              <div className="px-2 py-3 text-xs text-muted-foreground">{t('common.loading', 'Loading...')}</div>
            )}
            {messageSearchError && (
              <div className="px-2 py-2 text-xs text-destructive">{t('chat.messageSearchFailed', 'Message search failed.')}</div>
            )}
            {!isMessageSearchLoading && !messageSearchError && archiveRows.length === 0 && (
              <div className="px-2 py-2 text-xs text-muted-foreground">{t('chat.noMessageResults', 'No matching messages')}</div>
            )}
            {messageSearchNextOffset !== null && (
              <button
                type="button"
                disabled={isMessageSearchLoading}
                onClick={() => void runMessageSearch(
                  searchQuery.trim(),
                  searchableConversationIds,
                  messageSearchNextOffset,
                  true,
                )}
                className="mt-1 w-full rounded-md px-2 py-1.5 text-xs text-primary hover:bg-accent disabled:opacity-50"
              >
                {t('chat.loadMoreMessageResults', 'Load more')}
              </button>
            )}
          </div>}
          <RemoteCatalogActions />
        </div>

        {showArchived && hasOldConversations && <div className="shrink-0 border-t border-border p-2">
          <button type="button" data-open-old-conversations onClick={() => setShowOldConversations(true)}
            className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary">
            <Icon name="history" size={14} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">{t('chat.oldConversations.title')}</span>
            <Icon name="chevron-right" size={13} className="shrink-0" />
          </button>
        </div>}
      </aside>

      {source && transfer && <React.Suspense fallback={null}>
        <TransferConversationDialog key={source.id} ports={transfer.ports}
          source={{ id: source.id, title: source.title, providerId: source.provider_id ?? null, modelId: source.model_id ?? null }}
          send={async (target, selection) => {
            const { macroPilotRuntime } = await import('../../composition/macroPilotDesktop');
            transfer.ports.context();
            return macroPilotRuntime.sendConversation(source.id, target, selection);
          }}
          onClose={() => setTransfer(null)}
          onTransferred={() => { setTransfer(null); notify.success(t('chat.transfer.done')); }} />
      </React.Suspense>}
      {showOldConversations && <React.Suspense fallback={null}>
        <OldConversationsDialog conversations={conversations} onClose={() => setShowOldConversations(false)} />
      </React.Suspense>}
    </>
  );
};

export default ConversationArchive;
