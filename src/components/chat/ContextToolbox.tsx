import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConversationPermission } from '../../hooks/useConversationPermission';
import { useChatStore } from '../../stores/useChatStore';
import { isConversationRuntimeActive } from '../../domains/chat/runtimeState';
import { useCitationsStore } from '../../stores/useCitationsStore';
import type { Citation } from '../../stores/useCitationsStore';
import { useProviderStore } from '../../stores/useProviderStore';
import { useToolsStore } from '../../stores/useToolsStore';
import { selectEffectiveConfigDocument, useConfigStore } from '../../stores/useConfigStore';
import { canAnswerSecretRequests, isPrivateCallServer, loadStorableSecretRefs, storableSecretRefs } from '../../services/chatPrivateCall';
import { extractDomain, fetchWebPage } from '../../services/webFetch';
import { toServiceError } from '../../services/contracts/errors';
import { formatRelativeTimeShort } from '../../i18n/format';
import { cn } from '../../utils/cn';
import { Icon, type IconName } from '../ui/Icon';
import { ContextDirectoryPicker } from './ContextDirectoryPicker';
import { Input } from '../ui/Input';
import { Switch } from '../ui/Switch';
import { notify } from '../ui/toastService';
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
  acquireAttachmentImport,
} from '../../services/conversationFileAttachments';

interface ContextToolboxProps {
  className?: string;
}

type ToolboxTab = 'context' | 'tools';

const TOOL_DESCRIPTION_KEYS: Record<string, string> = {
  web_fetch: 'chat.contextToolbox.toolDescriptions.web_fetch',
  question: 'chat.contextToolbox.toolDescriptions.question',
  request_secret: 'chat.contextToolbox.toolDescriptions.request_secret',
  read_file: 'chat.contextToolbox.toolDescriptions.read_file',
  terminal_create_session: 'chat.contextToolbox.toolDescriptions.terminal_create_session',
};

const createManualMessageId = (): string =>
  `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const formatByteSize = (value?: number): string | null => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB'];
  let amount = value / 1024;
  let unitIndex = 0;
  while (amount >= 1024 && unitIndex < units.length - 1) {
    amount /= 1024;
    unitIndex += 1;
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unitIndex]}`;
};

const isInlineFavicon = (value?: string): value is string =>
  Boolean(value && /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,/i.test(value));

export const ContextToolbox: React.FC<ContextToolboxProps> = ({ className }) => {
  const { t, i18n } = useTranslation();
  const {
    selectedConversationId,
    conversations = [],
    conversationRuntimeById = {},
    createConversation,
    composerContextRefs,
    addComposerContextRef,
    removeComposerContextRef,
  } = useChatStore();
  const { getChatModeTools, isChatToolEnabled, isToolEnabled, toggleChatTool } = useToolsStore();
  const citations = useCitationsStore((state) => state.citations);
  const addCitation = useCitationsStore((state) => state.addCitation);
  const addCitationAndPersist = useCitationsStore((state) => state.addCitationAndPersist);
  const removeCitation = useCitationsStore((state) => state.removeCitation);
  const nativeToolsSupported = useProviderStore((state) => state.selectedSupportsNativeToolCalling());

  const [activeTab, setActiveTab] = useState<ToolboxTab>('context');
  const [adding, setAdding] = useState(false);
  const [fileImport, setFileImport] = useState<{ conversationId: string | null; error?: string } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isFetchingUrl, setIsFetchingUrl] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [urlError, setUrlError] = useState('');
  const [picker, setPicker] = useState<'link' | 'conversation' | 'folder' | 'project' | null>(null);
  const [directory, setDirectory] = useState<File[] | null>(null);
  const directoryRef = useRef<HTMLInputElement>(null);
  const [conversationSearch, setConversationSearch] = useState('');
  const closeAdd = useCallback(() => {
    setAdding(false);
    setPicker(null);
    setDirectory(null);
    setConversationSearch('');
  }, []);
  const [failedFaviconUrls, setFailedFaviconUrls] = useState<Set<string>>(() => new Set());
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const focusAction = useRef<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const activePicker = (picker === 'folder' || picker === 'project') && !directory ? null : picker;
  const returnToMenu = () => {
    setPicker(null);
    setDirectory(null);
    setConversationSearch('');
    setUrlError('');
    focusAction.current = picker;
  };
  useEffect(() => {
    if (!adding || activeTab !== 'context') return;
    if (activePicker) {
      menuRef.current?.querySelector<HTMLElement>('input:not(:disabled), [data-choice]')?.focus();
    } else if (focusAction.current) {
      menuRef.current?.querySelector<HTMLButtonElement>(`[data-action="${focusAction.current}"]`)?.focus();
      focusAction.current = null;
    }
  }, [adding, activePicker, activeTab]);
  useEffect(() => {
    setUrlInput('');
    setUrlError('');
    closeAdd();
  }, [closeAdd, selectedConversationId]);
  const locale = i18n.resolvedLanguage || i18n.language;
  const permission = useConversationPermission(selectedConversationId);
  const configSnapshot = useConfigStore(state => state.snapshot);
  const toolsConfig = selectEffectiveConfigDocument<{
    mcpServers?: Record<string, Record<string, unknown>>;
  }>(configSnapshot, 'tools');
  const mcpServers = toolsConfig?.mcpServers ?? {};
  // On the desktop, Rust says which saved places a write would accept.
  const [nativeStorableRefs, setNativeStorableRefs] = useState<string[] | null>(null);
  useEffect(() => {
    let current = true;
    void loadStorableSecretRefs(selectedConversationId ?? undefined).then(refs => { if (current) setNativeStorableRefs(refs); });
    return () => { current = false; };
  }, [configSnapshot, selectedConversationId, permission.level]);
  const storableRefs = nativeStorableRefs ?? storableSecretRefs({ declaredMcpServers: mcpServers });
  const secretRequestUnavailable = !canAnswerSecretRequests()
    ? t('chat.contextToolbox.secretRequestDesktopOnly', 'Available only in the desktop app.')
    : permission.level === 'strict'
      ? t('chat.contextToolbox.secretRequestStrict', 'Unavailable at the strict risk level.')
      : !Object.values(mcpServers).some(isPrivateCallServer) && storableRefs.length === 0
        ? t('chat.contextToolbox.secretRequestNoServer', 'Add a server in Settings > MCP Servers to receive the values.')
        : null;
  const effectiveConversationId = selectedConversationId;
  const targetConversation = conversations.find((conversation) => conversation.id === effectiveConversationId);
  const selectedConversationSources = composerContextRefs.filter((ref) => ref.kind === 'conversation');
  const eligibleConversations = useMemo(() => {
    if (!targetConversation) return [];
    return conversations
      .filter((conversation) => conversation.id !== targetConversation.id &&
        conversation.project_id === targetConversation.project_id &&
        !isConversationRuntimeActive(conversationRuntimeById[conversation.id]))
      .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  }, [conversations, conversationRuntimeById, targetConversation]);
  const showConversationSearch = eligibleConversations.length > 6;
  const canChooseSource = selectedConversationSources.length < 3 && eligibleConversations.some(
    conversation => !selectedConversationSources.some(ref => ref.id === conversation.id),
  );
  const sourceQuery = showConversationSearch ? conversationSearch.trim().toLocaleLowerCase() : '';
  const availableConversationSources = eligibleConversations.filter(conversation =>
    !selectedConversationSources.some(ref => ref.id === conversation.id) &&
    (!sourceQuery || conversation.title.toLocaleLowerCase().includes(sourceQuery))
  ).slice(0, 6);
  const contextCitations = useMemo(
    () =>
      effectiveConversationId
        ? citations.filter(
            (citation) =>
              citation.conversationId === effectiveConversationId &&
              citation.scope === 'context'
          )
        : [],
    [citations, effectiveConversationId]
  );
  const draftFiles = useCitationsStore(state => state.draftFiles);
  const quotaFiles = useMemo(
    () => [
      ...contextCitations.filter(citation => citation.type === 'file'),
      ...draftFiles.filter(file => file.conversationId === effectiveConversationId && file.submitting),
    ],
    [contextCitations, draftFiles, effectiveConversationId]
  );
  const contextCount = contextCitations.length + selectedConversationSources.length;
  const chatTools = getChatModeTools();

  const tabs: Array<{ id: ToolboxTab; label: string; icon: IconName; count?: number }> = [
    { id: 'context', label: t('chat.contextToolbox.tabs.context', 'Context'), icon: 'paperclip', count: contextCount },
    { id: 'tools', label: t('chat.contextToolbox.tabs.tools', 'Tools'), icon: 'tool' },
  ];

  const ensureConversation = useCallback(async () => {
    if (selectedConversationId) {
      return selectedConversationId;
    }
    const conversation = await createConversation(t('chat.newConversation', 'New Conversation'), null, null);
    return conversation.id;
  }, [createConversation, selectedConversationId, t]);

  const addContextCitationAndReveal = useCallback(async (
    citationData: Omit<Citation, 'id' | 'timestamp' | 'conversationId' | 'messageId' | 'scope'> & {
      messageId?: string;
    },
    conversationIdOverride?: string,
  ) => {
    const conversationId = conversationIdOverride ?? await ensureConversation();
    const citationId = addCitation({
      ...citationData,
      scope: 'context',
      messageId: citationData.messageId ?? createManualMessageId(),
      conversationId,
    });
    setActiveTab('context');
    return { citationId, conversationId };
  }, [addCitation, ensureConversation]);

  const handleFileSelect = useCallback(async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    setActiveTab('context');
    closeAdd();
    let releaseImport: (() => void) | undefined;
    try {
      releaseImport = acquireAttachmentImport();
      setFileImport({ conversationId: selectedConversationId });
      const prepared = await prepareConversationAttachments(files, {
        existingBytes: quotaFiles.reduce(
          (total, citation) => total + (citation.sizeBytes ?? 0),
          0,
        ),
        existingCount: quotaFiles.length,
      });
      const conversationId = await ensureConversation();
      await persistConversationAttachments(prepared, conversationId, addCitationAndPersist);
      setFileImport(null);
    } catch (error) {
      console.error('Failed to attach files:', error);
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
                : attachmentError?.fileName;
      if (releaseImport) {
        setFileImport({ conversationId: selectedConversationId, error: description || t('chat.contextToolbox.fileReadFailedTitle', 'Could not attach files') });
      }
      notify.error(
        t('chat.contextToolbox.fileReadFailedTitle', 'Could not attach files'),
        { description },
      );
    } finally {
      releaseImport?.();
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [addCitationAndPersist, closeAdd, ensureConversation, quotaFiles, selectedConversationId, t]);

  const handleDragOver = useCallback((event: React.DragEvent) => {
    if (activeTab !== 'context') return;
    event.preventDefault();
    setIsDragging(true);
  }, [activeTab]);

  const handleDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    setIsDragging(false);
    void handleFileSelect(event.dataTransfer.files);
  }, [handleFileSelect]);

  const handleAddUrl = async () => {
    if (isFetchingUrl) return;
    const raw = urlInput.trim();
    const normalizedUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (!raw) {
      setUrlError(t('chat.enterUrl', 'Enter a URL.'));
      return;
    }
    try {
      const parsed = new URL(normalizedUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid');
    } catch {
      setUrlError(t('chat.invalidUrl', 'Invalid URL'));
      return;
    }
    setActiveTab('context');
    setIsFetchingUrl(true);
    let conversationId: string | undefined;
    try {
      conversationId = await ensureConversation();
      // A global refusal also prevents previews. The Chat switch only limits model calls.
      const fetched = isToolEnabled('web_fetch') ? await fetchWebPage(normalizedUrl) : null;
      await addContextCitationAndReveal({
        type: 'web',
        source: fetched?.url ?? normalizedUrl,
        title: fetched?.title ?? extractDomain(normalizedUrl),
        snippet: fetched?.snippet,
        content: fetched?.content,
        url: fetched?.url ?? normalizedUrl,
        favicon: fetched?.favicon,
      }, conversationId);
      setUrlInput('');
      setUrlError('');
      setPicker(current => current === 'link' ? null : current);
    } catch (error) {
      console.error('Failed to fetch URL preview:', error);
      notify.error(
        t('chat.contextToolbox.urlPreviewFailedTitle', 'Could not fetch URL preview'),
        {
          description: toServiceError(error).code === 'WEB_FETCH_DESTINATION_BLOCKED'
            ? t('chat.contextToolbox.urlPreviewBlockedDescription', 'For security, previews cannot access local, private, reserved or link-local network addresses. Use a public URL.')
            : normalizedUrl,
        }
      );
      if (!conversationId) return;
      await addContextCitationAndReveal({
        type: 'web',
        source: normalizedUrl,
        title: extractDomain(normalizedUrl),
        url: normalizedUrl,
      }, conversationId);
      setUrlInput('');
      setUrlError('');
      setPicker(current => current === 'link' ? null : current);
    } finally {
      setIsFetchingUrl(false);
    }
  };

  const handleFaviconError = useCallback((src: string) => {
    setFailedFaviconUrls((current) => {
      if (current.has(src)) return current;
      const next = new Set(current);
      next.add(src);
      return next;
    });
  }, []);

  const handlePaste = useCallback(async () => {
    setActiveTab('context');
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        notify.error(t('chat.contextToolbox.clipboardEmptyTitle', 'Clipboard is empty'));
        return;
      }
      const conversationId = await ensureConversation();
      await addContextCitationAndReveal({
        type: 'document',
        source: t('chat.contextToolbox.clipboard', 'Clipboard'),
        title: t('chat.contextToolbox.clipboardText', 'Clipboard text'),
        snippet: text.slice(0, 1000) + (text.length > 1000 ? '...' : ''),
        content: text,
      }, conversationId);
    } catch (error) {
      console.error('Failed to read clipboard:', error);
      notify.error(t('chat.contextToolbox.clipboardReadFailedTitle', 'Could not read clipboard'));
    }
  }, [addContextCitationAndReveal, ensureConversation, t]);

  const openDirectory = (kind: 'folder' | 'project') => {
    setDirectory(null);
    setPicker(kind);
    directoryRef.current?.click();
  };

  const handleUploadClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const renderToolTooltip = (toolId: string) => {
    if (toolId === 'request_secret' && secretRequestUnavailable) return secretRequestUnavailable;
    if (!nativeToolsSupported) {
      return t('chat.contextToolbox.nativeToolTooltip', 'The selected model does not support native tool calls.');
    }
    return null;
  };

  const selectionHint = t('chat.contextToolbox.selection', 'Choose files from a project or folder. Only selected files are attached.');
  const handleAction = (id: string) => {
    switch (id) {
      case 'file': return handleUploadClick();
      case 'project':
      case 'folder': return openDirectory(id);
      case 'conversation':
      case 'link': return setPicker(id);
      case 'clipboard':
        closeAdd();
        void handlePaste();
    }
  };
  const actions: Array<{
    id: string; label: string; icon: IconName;
    disabled?: boolean; hint?: string; tour?: string;
  }> = [
    { id: 'file', label: t('chat.contextToolbox.file', 'File'), icon: 'file', tour: 'chat-context-upload', hint: selectionHint },
    { id: 'folder', label: t('chat.contextToolbox.folder', 'Folder'), icon: 'folder', hint: selectionHint },
    { id: 'project', label: t('project.project', 'Project'), icon: 'folder-git-2', hint: selectionHint },
    { id: 'link', label: t('chat.contextToolbox.link', 'Link'), icon: 'link' },
    { id: 'conversation', label: t('chat.contextToolbox.conversation', 'Conversation'), icon: 'message-square',
      disabled: !canChooseSource,
      hint: targetConversation ? t('chat.contextToolbox.conversationSourcesHint', 'Choose up to three conversations in this project. Relevant passages are selected and cited when you send.')
        : t('chat.contextToolbox.selectConversationFirst', 'Open a conversation to add a source.') },
    { id: 'clipboard', label: t('chat.contextToolbox.clipboard', 'Clipboard'), icon: 'clipboard', tour: 'chat-context-paste' },
  ];
  const pickerLabel = actions.find(action => action.id === activePicker)?.label;

  return (
    <aside
      onKeyDown={event => {
        if (event.key !== 'Escape' || activeTab !== 'context' || !adding) return;
        event.preventDefault();
        event.stopPropagation();
        if (activePicker) returnToMenu();
        else {
          closeAdd();
          addButtonRef.current?.focus();
        }
      }}
      className={cn('h-full w-full bg-card border-l border-border flex flex-col', className)}
      aria-label={t('chat.toolbox', 'Toolbox')}
      data-tour-id="chat-toolbox-panel"
      onDragOver={handleDragOver}
      onDragLeave={(event) => { event.preventDefault(); setIsDragging(false); }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={CONVERSATION_ATTACHMENT_ACCEPT}
        className="hidden"
        onChange={(event) => void handleFileSelect(event.target.files)}
      />
      <input type="file" multiple className="hidden" ref={directoryRef} {...{ webkitdirectory: '' }}
        onChange={event => {
          const files = Array.from(event.target.files ?? []);
          // Only inspect local paths until the user confirms a selection.
          setDirectory(picker === 'project'
            ? files.filter(file => !/(^|\/)(\.git|node_modules|target)(\/|$)/.test(file.webkitRelativePath))
            : files);
          event.target.value = '';
        }} />
      <div className="h-12 shrink-0 border-b border-border flex items-center px-2 gap-1" data-tour-id="chat-toolbox-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            aria-pressed={activeTab === tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={cn(
              'flex-1 flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium transition-all duration-200',
              activeTab === tab.id ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
            )}
          >
            <Icon name={tab.icon} size={12} />
            {tab.label}
            {typeof tab.count === 'number' && tab.count > 0 && (
              <span className="ml-0.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                {tab.count}
              </span>
            )}
          </button>
        ))}
      </div>
      <div ref={scrollRef} className="relative flex-1 overflow-y-auto scroll-pt-12 px-3 pb-3">
        {isDragging && activeTab === 'context' && (
          <div className="absolute inset-0 bg-primary/10 border-2 border-dashed border-primary/50 m-4 rounded-lg flex items-center justify-center z-20 pointer-events-none">
            <div className="text-center">
              <Icon name="upload" size={24} className="text-primary mx-auto mb-2" />
              <p className="text-sm text-primary font-medium">{t('chat.contextToolbox.dropFilesHere', 'Drop files here')}</p>
            </div>
          </div>
        )}

        {activeTab === 'context' && (
          <section className="space-y-2">
              <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-card pt-3 pb-1">
                <h3 className="text-xs font-semibold" title={t('chat.contextToolbox.sharing', 'Until removed, titles and excerpts or URLs are sent to the AI. With Read File enabled, it can also read attached files and pasted text.')}>{t('chat.contextToolbox.thisChat', 'This conversation')}</h3>
                <button ref={addButtonRef} type="button" aria-expanded={adding} onClick={() => {
                  if (adding) return closeAdd();
                  if (scrollRef.current) scrollRef.current.scrollTop = 0;
                  setAdding(true);
                }}
                  className={cn('flex h-7 shrink-0 items-center gap-1 rounded-md px-2.5 text-xs font-medium transition-colors',
                    adding ? 'bg-accent text-foreground hover:bg-muted' : 'bg-primary text-primary-foreground hover:bg-primary/90')}>
                  <Icon name={adding ? 'x' : 'plus'} size={13} />
                  {adding ? t('common.close', 'Close') : t('common.add', 'Add')}
                </button>
              </div>
              {adding && <div ref={menuRef} className="space-y-2 rounded-lg border border-border bg-popover p-2 shadow-sm">
                {activePicker ? (
                  <div className="flex items-center gap-2 border-b border-border pb-2">
                    <button type="button" onClick={returnToMenu} aria-label={t('common.previous', 'Previous')}
                      className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
                      <Icon name="arrow-left" size={15} />
                    </button>
                    <span className="truncate text-xs font-medium">{pickerLabel}</span>
                    {activePicker === 'conversation' && <span className="ml-auto pr-1 text-xs tabular-nums text-muted-foreground">{selectedConversationSources.length} / 3</span>}
                  </div>
                ) : (
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,max(6.5rem,30%)),1fr))] gap-1">
                    {actions.map(action => (
                      <button key={action.id} type="button" onClick={() => handleAction(action.id)} disabled={action.disabled}
                        data-action={action.id} data-tour-id={action.tour} title={action.hint ?? action.label}
                        className="group flex min-w-0 flex-col items-center justify-center gap-1.5 rounded-md bg-muted/40 px-1 py-2.5 text-xs transition-colors hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
                        <Icon name={action.icon} size={17} className="text-muted-foreground group-hover:text-primary" />
                        <span className="max-w-full truncate">{action.label}</span>
                      </button>
                    ))}
                  </div>
                )}
                {picker === 'conversation' && canChooseSource && <>
                  {showConversationSearch && <Input
                    value={conversationSearch}
                    onChange={(event) => setConversationSearch(event.target.value)}
                    placeholder={t('chat.contextToolbox.searchConversations', 'Find a conversation')}
                    className="h-8"
                  />}
                  <div className="max-h-48 overflow-y-auto space-y-1">
                    {!availableConversationSources.length && <p className="text-xs text-muted-foreground">{t('chat.noResults', 'No conversations found')}</p>}
                    {availableConversationSources.map((conversation) => (
                      <button
                        key={conversation.id}
                        data-choice="" title={conversation.title}
                        type="button"
                        onClick={() => {
                          addComposerContextRef({
                            id: conversation.id,
                            kind: 'conversation',
                            title: conversation.title,
                            data: { conversationId: conversation.id },
                          });
                          closeAdd();
                        }}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs hover:bg-accent focus-visible:bg-accent"
                      >
                        <Icon name="message-square" size={12} />
                        <span className="min-w-0 flex-1 truncate">{conversation.title}</span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {formatRelativeTimeShort(conversation.updated_at, Date.now(), locale)}
                        </span>
                      </button>
                    ))}
                  </div>
                </>}
                {(picker === 'folder' || picker === 'project') && directory && (
                  <ContextDirectoryPicker files={directory} existingCount={quotaFiles.length} onAttach={files => void handleFileSelect(files)} />
                )}
                {picker === 'link' && <div data-tour-id="chat-context-add-url" className="space-y-2">
                  <div className="flex items-center gap-2">
                    <Input
                      disabled={isFetchingUrl}
                      aria-label={t('chat.contextToolbox.addUrl', 'Add URL')}
                      value={urlInput}
                      onChange={(event) => { setUrlInput(event.target.value); if (urlError) setUrlError(''); }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') { event.preventDefault(); void handleAddUrl(); }
                      }}
                      error={Boolean(urlError)}
                      placeholder={t('chat.contextToolbox.urlPlaceholder', 'https://example.com/article')}
                      className="h-9 min-w-0 flex-1"
                    />
                    <button onClick={() => void handleAddUrl()} disabled={isFetchingUrl} className="h-9 shrink-0 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60 transition-colors">
                      {isFetchingUrl ? t('chat.contextToolbox.fetching', 'Fetching...') : t('chat.contextToolbox.addUrl', 'Add URL')}
                    </button>
                  </div>
                  {urlError && <p role="alert" className="text-xs text-destructive">{urlError}</p>}
                </div>}
              </div>}
              {fileImport && fileImport.conversationId === selectedConversationId && (
                fileImport.error
                  ? <p role="alert" className="text-xs text-destructive break-words">{fileImport.error}</p>
                  : <p role="status" className="text-xs text-muted-foreground">{t('chat.contextToolbox.reading', 'Reading files…')}</p>
              )}
              {!adding && !contextCount && fileImport?.conversationId !== selectedConversationId && (
                <button type="button" onClick={handleUploadClick} className="flex w-full flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-muted/20 py-5 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:bg-primary/5 hover:text-foreground">
                  <Icon name="upload" size={18} />
                  {t('chat.contextToolbox.dropFilesHere', 'Drop files here')}
                </button>
              )}
              {contextCitations.map((citation) => {
                const web = citation.type === 'web';
                const favicon = web && isInlineFavicon(citation.favicon) && !failedFaviconUrls.has(citation.favicon) ? citation.favicon : null;
                const metadata = [
                  web ? (citation.url ? extractDomain(citation.url) : citation.source) : formatByteSize(citation.sizeBytes),
                  formatRelativeTimeShort(citation.timestamp, Date.now(), locale),
                ].filter(Boolean).join(' · ');
                const label = <>
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted">
                    {favicon ? <img src={favicon} alt="" className="size-4 shrink-0" onError={() => handleFaviconError(favicon)} />
                      : <Icon name={web ? 'globe' : citation.type === 'file' ? 'file' : 'clipboard'} size={15} className="shrink-0 text-muted-foreground" />}
                  </span>
                  <span className="min-w-0">
                    <span title={web ? citation.url : citation.title} className="block truncate text-sm">{citation.title}</span>
                    <span className="block truncate text-xs text-muted-foreground" title={citation.snippet ? t('chat.contextToolbox.excerpt', 'Excerpt available') : undefined}>{metadata}</span>
                    {!citation.snippet && <span className="block text-xs text-amber-700 dark:text-amber-300">{web
                        ? t('chat.contextToolbox.urlOnly', 'Page unavailable · URL only')
                        : t('chat.contextToolbox.noExcerpt', 'No excerpt available')}</span>}
                  </span>
                </>;
                return (
                  <div key={citation.id} className="flex items-center gap-2 rounded-lg border border-border px-2 py-1.5 hover:bg-accent/50">
                    {web && citation.url
                      ? <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-primary"
                          title={citation.url} onClick={() => window.open(citation.url, '_blank', 'noopener,noreferrer')}>{label}</button>
                      : <div className="flex min-w-0 flex-1 items-center gap-2">{label}</div>}
                    <button type="button" onClick={() => removeCitation(citation.id)}
                      className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                      title={t('chat.contextToolbox.removeFromContext', 'Remove from context')}
                      aria-label={t('chat.contextToolbox.removeFromContext', 'Remove from context') + ' · ' + citation.title}>
                      <Icon name="x" size={12} />
                    </button>
                  </div>
                );
              })}
              {selectedConversationSources.map(ref => (
                <div key={ref.id} className="flex items-center gap-2 rounded-lg border border-border px-2 py-1.5 hover:bg-accent/50">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                    <Icon name="message-square" size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm" title={ref.title}>{ref.title}</span>
                    <span className="block text-xs text-primary">{t('chat.contextToolbox.nextOnly', 'Next message')}</span>
                  </span>
                  <button type="button" onClick={() => removeComposerContextRef(ref.id, 'conversation')}
                    aria-label={t('chat.contextToolbox.removeConversationSource', 'Remove conversation source') + ' · ' + ref.title}
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"><Icon name="x" size={12} /></button>
                </div>
              ))}
          </section>
        )}

        {activeTab === 'tools' && (
          <div className="space-y-3 pt-3">
            {!nativeToolsSupported && <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">{t('chat.contextToolbox.toolsUnavailableWarning', 'Tools are unavailable for the currently selected provider or model. Select a model with native tool calling support to enable them.')}</div>}
            <section>
              <h3 className="mb-3 flex h-7 items-center text-xs font-semibold">
                {selectedConversationId ? t('chat.contextToolbox.thisChat', 'This conversation')
                  : t('chat.contextToolbox.openChat', 'Open a conversation to configure tools.')}
              </h3>
              <div className="space-y-1">
                {chatTools.length > 0 ? chatTools.map((tool) => {
                  const tooltip = renderToolTooltip(tool.id);
                  const disabled = !selectedConversationId || Boolean(tooltip) || !isChatToolEnabled(tool.id);
                  const toolName = t(`tools.labels.${tool.id}`, tool.name);
                  const description = TOOL_DESCRIPTION_KEYS[tool.id] ? t(TOOL_DESCRIPTION_KEYS[tool.id], tool.description) : tool.description;
                  const switchId = `context-toolbox-${tool.id}`;
                  const reasonId = `${switchId}-unavailable`;
                  return (
                    <div key={tool.id} title={tooltip || description} className="flex items-center gap-2 px-2 py-2 rounded-lg hover:bg-accent transition-colors">
                      <div className={cn('size-7 rounded-md flex items-center justify-center shrink-0 bg-muted text-muted-foreground', disabled && 'opacity-50')}><Icon name={tool.icon as IconName} size={15} /></div>
                      <div className="flex-1 min-w-0">
                        <label htmlFor={switchId} className={cn('block text-sm text-foreground', disabled ? 'opacity-50' : 'cursor-pointer')}><span>{toolName}</span></label>
                        {tooltip && <p id={reasonId} className="sr-only">{tooltip}</p>}
                      </div>
                      <Switch id={switchId} aria-label={toolName} aria-description={description} aria-describedby={tooltip ? reasonId : undefined} checked={isChatToolEnabled(tool.id, selectedConversationId)} disabled={disabled} onCheckedChange={() => { if (!disabled && selectedConversationId) void toggleChatTool(tool.id, selectedConversationId); }} />
                    </div>
                  );
                }) : <p className="text-sm text-muted-foreground text-center py-4">{t('chat.contextToolbox.noToolsEnabled', 'No tools enabled')}</p>}
              </div>
            </section>
          </div>
        )}

      </div>
    </aside>
  );
};

export default ContextToolbox;
