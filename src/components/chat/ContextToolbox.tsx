import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
  const [isDragging, setIsDragging] = useState(false);
  const [isFetchingUrl, setIsFetchingUrl] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [urlError, setUrlError] = useState('');
  const [conversationSearch, setConversationSearch] = useState('');
  const [failedFaviconUrls, setFailedFaviconUrls] = useState<Set<string>>(() => new Set());
  const [lastAddedContextCitationId, setLastAddedContextCitationId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const locale = i18n.resolvedLanguage || i18n.language;
  const configSnapshot = useConfigStore(state => state.snapshot);
  const toolsConfig = selectEffectiveConfigDocument<{
    riskLevel?: string; mcpServers?: Record<string, Record<string, unknown>>;
  }>(configSnapshot, 'tools');
  const mcpServers = toolsConfig?.mcpServers ?? {};
  // On the desktop, Rust says which saved places a write would accept.
  const [nativeStorableRefs, setNativeStorableRefs] = useState<string[] | null>(null);
  useEffect(() => {
    let current = true;
    void loadStorableSecretRefs().then(refs => { if (current) setNativeStorableRefs(refs); });
    return () => { current = false; };
  }, [configSnapshot]);
  const storableRefs = nativeStorableRefs ?? storableSecretRefs({ declaredMcpServers: mcpServers });
  // Chat has no project, so the global tools document decides what a secret request can reach.
  const secretRequestUnavailable = !canAnswerSecretRequests()
    ? t('chat.contextToolbox.secretRequestDesktopOnly', 'Available only in the desktop app.')
    : toolsConfig?.riskLevel === 'strict'
      ? t('chat.contextToolbox.secretRequestStrict', 'Unavailable at the strict risk level.')
      : !Object.values(mcpServers).some(isPrivateCallServer) && storableRefs.length === 0
        ? t('chat.contextToolbox.secretRequestNoServer', 'Add an MCP server in Settings > Tools to receive the values.')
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
  const showConversationSources = !targetConversation || eligibleConversations.length > 0 || selectedConversationSources.length > 0;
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
  const fileCitations = useMemo(
    () => contextCitations.filter((citation) => citation.type === 'file'),
    [contextCitations]
  );
  const documentCitations = useMemo(
    () => contextCitations.filter((citation) => citation.type === 'document'),
    [contextCitations]
  );
  const webCitations = useMemo(
    () => contextCitations.filter((citation) => citation.type === 'web'),
    [contextCitations]
  );
  const contextCount = contextCitations.length;
  const chatTools = getChatModeTools();

  const tabs: Array<{ id: ToolboxTab; label: string; icon: IconName; count?: number }> = [
    { id: 'context', label: t('chat.contextToolbox.tabs.context', 'Context'), icon: 'paperclip', count: contextCount },
    { id: 'tools', label: t('chat.contextToolbox.tabs.tools', 'Tools'), icon: 'tool', count: chatTools.length },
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
    setLastAddedContextCitationId(citationId);
    return { citationId, conversationId };
  }, [addCitation, ensureConversation]);

  const handleFileSelect = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setActiveTab('context');
    let releaseImport: (() => void) | undefined;
    try {
      releaseImport = acquireAttachmentImport();
      const prepared = await prepareConversationAttachments(files, {
        existingBytes: fileCitations.reduce(
          (total, citation) => total + (citation.sizeBytes ?? 0),
          0,
        ),
        existingCount: fileCitations.length,
      });
      const conversationId = await ensureConversation();
      const ids = await persistConversationAttachments(prepared, conversationId, addCitationAndPersist);
      setLastAddedContextCitationId(ids.at(-1) ?? null);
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
      notify.error(
        t('chat.contextToolbox.fileReadFailedTitle', 'Could not attach files'),
        { description },
      );
    } finally {
      releaseImport?.();
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [addCitationAndPersist, ensureConversation, fileCitations, t]);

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
    const conversationId = await ensureConversation();
    setActiveTab('context');
    setIsFetchingUrl(true);
    try {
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
      window.setTimeout(() => urlInputRef.current?.focus(), 0);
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
      await addContextCitationAndReveal({
        type: 'web',
        source: normalizedUrl,
        title: extractDomain(normalizedUrl),
        url: normalizedUrl,
      }, conversationId);
      setUrlInput('');
      setUrlError('');
      window.setTimeout(() => urlInputRef.current?.focus(), 0);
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

  return (
    <aside
      className={cn('h-full w-full bg-card border-l border-border flex flex-col', className)}
      data-tour-id="chat-toolbox-panel"
      onDragOver={handleDragOver}
      onDragLeave={(event) => { event.preventDefault(); setIsDragging(false); }}
      onDrop={handleDrop}
    >
      <div className="h-12 border-b border-border flex items-center justify-between px-4">
        <h1 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <Icon name="layout-grid" size={16} className="text-primary" />
          {t('chat.toolbox', 'Toolbox')}
        </h1>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={CONVERSATION_ATTACHMENT_ACCEPT}
        className="hidden"
        onChange={(event) => void handleFileSelect(event.target.files)}
      />
      <div className="h-10 border-b border-border flex items-center px-2 gap-1" data-tour-id="chat-toolbox-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.id}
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
      <div className="flex-1 overflow-y-auto p-4 relative">
        {isDragging && activeTab === 'context' && (
          <div className="absolute inset-0 bg-primary/10 border-2 border-dashed border-primary/50 m-4 rounded-lg flex items-center justify-center z-10 pointer-events-none">
            <div className="text-center">
              <Icon name="upload" size={24} className="text-primary mx-auto mb-2" />
              <p className="text-sm text-primary font-medium">{t('chat.contextToolbox.dropFilesHere', 'Drop files here')}</p>
            </div>
          </div>
        )}

        {activeTab === 'context' && (
          <div className="space-y-4">
            {showConversationSources && <section className="space-y-2">
              <h3 className="flex items-center justify-between text-xs font-medium text-muted-foreground uppercase tracking-wider">
                {t('chat.contextToolbox.conversationSources', 'Conversation sources')}
                {targetConversation && <span className="tabular-nums tracking-normal"
                  title={t('chat.contextToolbox.conversationSourcesHint', 'Choose up to three conversations in this project. Relevant passages are selected and cited when you send.')}>
                  {selectedConversationSources.length} / 3
                </span>}
              </h3>
              {targetConversation ? (
                <>
                  {selectedConversationSources.map((ref) => (
                    <div key={ref.id} className="flex items-center gap-2 rounded-md border border-primary/25 bg-primary/10 px-2 py-1.5 text-xs">
                      <Icon name="check" size={12} className="text-primary" />
                      <span className="min-w-0 flex-1 truncate">{ref.title}</span>
                      <button type="button" onClick={() => removeComposerContextRef(ref.id, 'conversation')}
                        aria-label={t('chat.contextToolbox.removeConversationSource', 'Remove conversation source')}
                        className="text-muted-foreground hover:text-foreground"><Icon name="x" size={12} /></button>
                    </div>
                  ))}
                  {selectedConversationSources.length < 3 && <>
                    {showConversationSearch && <Input
                      value={conversationSearch}
                      onChange={(event) => setConversationSearch(event.target.value)}
                      placeholder={t('chat.contextToolbox.searchConversations', 'Find a conversation')}
                      className="h-8"
                    />}
                    <div className="max-h-48 overflow-y-auto space-y-1">
                      {availableConversationSources.map((conversation) => (
                        <button
                          key={conversation.id}
                          type="button"
                          onClick={() => addComposerContextRef({
                            id: conversation.id,
                            kind: 'conversation',
                            title: conversation.title,
                            data: { conversationId: conversation.id },
                          })}
                          className="flex w-full items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left text-xs hover:bg-accent"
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
                </>
              ) : <p className="text-xs text-muted-foreground">{t('chat.contextToolbox.selectConversationFirst', 'Open a conversation to add a source.')}</p>}
            </section>}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <h3 className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t('chat.contextToolbox.attachedFiles', 'Attached files')}</h3>
                  {fileCitations.length > 0 && <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">{fileCitations.length}</span>}
                </div>
                <button
                  onClick={handleUploadClick}
                  title={t('chat.contextToolbox.dropFilesOrClick', 'Drop files here or click to add')}
                  data-tour-id="chat-context-upload"
                  className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-accent transition-colors"
                >
                  <Icon name="upload" size={13} className="text-muted-foreground" />
                  {t('chat.contextToolbox.upload', 'Upload')}
                </button>
              </div>
              {fileCitations.length > 0 && (
                <div className="space-y-2">
                  {fileCitations.map((citation) => {
                    const sizeLabel = formatByteSize(citation.sizeBytes);
                    const metadata = [
                      sizeLabel,
                      formatRelativeTimeShort(citation.timestamp, Date.now(), locale),
                    ].filter(Boolean);
                    return (
                      <div
                        key={citation.id}
                        className={cn(
                          'flex items-center gap-3 rounded-lg border border-border px-3 py-2 transition-colors hover:bg-accent/50',
                          citation.id === lastAddedContextCitationId && 'border-primary/50 bg-primary/5 ring-1 ring-primary/20'
                        )}
                      >
                        <div className="w-8 h-8 rounded-md bg-muted flex items-center justify-center shrink-0">
                          <Icon name="file" size={14} className="text-muted-foreground" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm text-foreground truncate">{citation.title}</p>
                          <p className="text-xs text-muted-foreground truncate">{metadata.join(' • ')}</p>
                        </div>
                        <button
                          onClick={() => removeCitation(citation.id)}
                          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                          title={t('chat.contextToolbox.removeFromContext', 'Remove from context')}
                          aria-label={t('chat.contextToolbox.removeFromContext', 'Remove from context')}
                        >
                          <Icon name="x" size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <h3 className="text-xs font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-2"><Icon name="link" size={12} />{t('chat.contextToolbox.addedLinks', 'Added links')}</h3>
                  {webCitations.length > 0 && <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">{webCitations.length}</span>}
                </div>
              </div>
              <div data-tour-id="chat-context-add-url" className="space-y-2">
                <div className="flex items-center gap-2">
                  <Input
                    ref={urlInputRef}
                    value={urlInput}
                    onChange={(event) => { setUrlInput(event.target.value); if (urlError) setUrlError(''); }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') { event.preventDefault(); void handleAddUrl(); }
                      if (event.key === 'Escape') { event.preventDefault(); setUrlInput(''); setUrlError(''); }
                    }}
                    error={Boolean(urlError)}
                    placeholder={t('chat.contextToolbox.urlPlaceholder', 'https://example.com/article')}
                    className="h-9 min-w-0 flex-1"
                  />
                  <button onClick={() => void handleAddUrl()} disabled={isFetchingUrl} className="h-9 shrink-0 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60 transition-colors">
                    {isFetchingUrl ? t('chat.contextToolbox.fetching', 'Fetching...') : t('common.add', 'Add')}
                  </button>
                </div>
                {urlError && <p className="text-xs text-red-500">{urlError}</p>}
              </div>
              {webCitations.length > 0 && (
                <div className="space-y-2">
                  {webCitations.map((citation) => {
                    const metadata = [
                      citation.url ? extractDomain(citation.url) : citation.source,
                      formatRelativeTimeShort(citation.timestamp, Date.now(), locale),
                    ].filter(Boolean);
                    const faviconSrc = isInlineFavicon(citation.favicon) ? citation.favicon : '';
                    const showFavicon = faviconSrc && !failedFaviconUrls.has(faviconSrc);
                    return (
                      <div
                        key={citation.id}
                        className={cn(
                          'flex items-center gap-3 rounded-lg border border-border px-3 py-2 transition-colors hover:bg-accent/50',
                          citation.id === lastAddedContextCitationId && 'border-primary/50 bg-primary/5 ring-1 ring-primary/20'
                        )}
                      >
                        <button onClick={() => citation.url && window.open(citation.url, '_blank', 'noopener,noreferrer')} className="w-8 h-8 rounded-md bg-muted flex items-center justify-center shrink-0 overflow-hidden" title={t('chat.contextToolbox.openSource', 'Open source')}>
                          {showFavicon ? (
                            <img
                              src={faviconSrc}
                              alt=""
                              className="w-4 h-4"
                              onError={() => handleFaviconError(faviconSrc)}
                            />
                          ) : (
                            <Icon name="globe" size={14} className="text-muted-foreground" />
                          )}
                        </button>
                        <button onClick={() => citation.url && window.open(citation.url, '_blank', 'noopener,noreferrer')} className="flex-1 min-w-0 text-left" title={t('chat.contextToolbox.openSource', 'Open source')}>
                          <p className="text-sm text-foreground truncate hover:text-primary transition-colors">{citation.title}</p>
                          <p className="text-xs text-muted-foreground truncate">{metadata.join(' • ')}</p>
                        </button>
                        <button
                          onClick={() => removeCitation(citation.id)}
                          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                          title={t('chat.contextToolbox.removeFromContext', 'Remove from context')}
                          aria-label={t('chat.contextToolbox.removeFromContext', 'Remove from context')}
                        >
                          <Icon name="x" size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <h3 className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t('chat.contextToolbox.pastedText', 'Pasted text')}</h3>
                  {documentCitations.length > 0 && <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">{documentCitations.length}</span>}
                </div>
                <button
                  onClick={() => void handlePaste()}
                  data-tour-id="chat-context-paste"
                  className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-accent transition-colors"
                >
                  <Icon name="clipboard" size={13} className="text-muted-foreground" />
                  {t('chat.contextToolbox.paste', 'Paste')}
                </button>
              </div>
              {documentCitations.length > 0 && (
                <div className="space-y-2">
                  {documentCitations.map((citation) => {
                    const metadata = [
                      formatRelativeTimeShort(citation.timestamp, Date.now(), locale),
                    ].filter(Boolean);
                    return (
                      <div
                        key={citation.id}
                        className={cn(
                          'flex items-center gap-3 rounded-lg border border-border px-3 py-2 transition-colors hover:bg-accent/50',
                          citation.id === lastAddedContextCitationId && 'border-primary/50 bg-primary/5 ring-1 ring-primary/20'
                        )}
                      >
                        <div className="w-8 h-8 rounded-md bg-muted flex items-center justify-center shrink-0">
                          <Icon name="clipboard" size={14} className="text-muted-foreground" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm text-foreground truncate">{citation.title}</p>
                          <p className="text-xs text-muted-foreground truncate">{metadata.join(' • ')}</p>
                        </div>
                        <button
                          onClick={() => removeCitation(citation.id)}
                          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                          title={t('chat.contextToolbox.removeFromContext', 'Remove from context')}
                          aria-label={t('chat.contextToolbox.removeFromContext', 'Remove from context')}
                        >
                          <Icon name="x" size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {activeTab === 'tools' && (
          <div className="space-y-4">
            {!nativeToolsSupported && <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">{t('chat.contextToolbox.toolsUnavailableWarning', 'Tools are unavailable for the currently selected provider or model. Select a model with native tool calling support to enable them.')}</div>}
            <section>
              <h3 className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-3">{t('chat.contextToolbox.builtInTools', 'Built-in Tools')}</h3>
              <div className="space-y-1">
                {chatTools.length > 0 ? chatTools.map((tool) => {
                  const tooltip = renderToolTooltip(tool.id);
                  const disabled = Boolean(tooltip);
                  const toolName = t(`tools.labels.${tool.id}`, tool.name);
                  const reasonId = `context-toolbox-${tool.id}-unavailable`;
                  return (
                    <div key={tool.id} className="flex items-center gap-3 px-3 py-2 rounded-lg hover:bg-accent transition-colors">
                      <div className={cn('w-7 h-7 rounded-lg bg-primary/10 flex items-center justify-center shrink-0', disabled && 'opacity-50')}><Icon name={tool.icon as any} size={12} className="text-primary" /></div>
                      <div className="flex-1 min-w-0">
                        <p className={cn('text-sm text-foreground', disabled && 'opacity-50')}>{toolName}</p>
                        <p className={cn('text-xs text-muted-foreground truncate', disabled && 'opacity-50')}>{TOOL_DESCRIPTION_KEYS[tool.id] ? t(TOOL_DESCRIPTION_KEYS[tool.id], tool.description) : tool.description}</p>
                        {tooltip && <p id={reasonId} className="mt-0.5 text-xs text-muted-foreground break-words">{tooltip}</p>}
                      </div>
                      <Switch aria-label={toolName} aria-describedby={tooltip ? reasonId : undefined} checked={isChatToolEnabled(tool.id)} disabled={disabled} onCheckedChange={() => { if (!disabled) toggleChatTool(tool.id); }} />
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
