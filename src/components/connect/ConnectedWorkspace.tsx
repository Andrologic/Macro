import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { LockKeyhole, RefreshCw } from 'lucide-react';
import { WorkspaceNavigationContext } from '../../composition/workspaceNavigation';
import { connectReaderLimits } from '../../composition/macroConnectConsumer';
import { useConsumerReader } from '../../hooks/useConsumerReader';
import type { ConsumerReader, ConsumerReaderPorts, ReaderMode, ReaderPanel } from '../../services/macroPilot/consumerReader';
import type { ContentConversationCard, ContentTranscriptMessage, ContentWorkspaceEntry } from '../../services/macroPilot/contentProtocol';
import { TranscriptPositionContext, type TranscriptPosition } from '../chat/transcriptPosition';
import { ConversationRow } from '../chat/ConversationRow';
import { NewRemoteConversation } from './NewRemoteConversation';
import { OutgoingMessage, RemoteChatComposer, RemoteChatHeader, RemoteQuestionnaire, RemoteToolApproval, SendingFooter, useRemoteInteraction } from './RemoteChatComposer';
import { ChatAssistantActivity, ChatConversationPanel, ChatSurface, ChatTranscript, ChatTranscriptContent, chatTranscriptPaddingClass } from '../chat/ChatLayout';
import { ChatPlainText, ChatTurn, useMessageCopyFeedback } from '../chat/ChatTurn';
import { ThinkingBlock } from '../chat/ThinkingBlock';
import { ScrollSeparator } from '../chat/ScrollSeparator';
import { useScrollMagnet } from '../../hooks/useScrollMagnet';
import { Button } from '../ui/Button';
import { cn } from '../../utils/cn';
import { formatDate } from '../../i18n/format';

export type RemoteRow = { kind: 'remote'; id: string; card: ContentConversationCard; panel: ReaderPanel };
export type WorkspaceRow = { id: string; entry: ContentWorkspaceEntry; panel: ReaderPanel };
type Workspace = ReturnType<typeof useConsumerReader> & ReturnType<typeof useRemoteInteraction> & {
  active?: ReaderPanel;
  creating?: string;
  destinations: ReaderPanel[];
  startChat(key: string): void;
  transferPorts: ConsumerReaderPorts | null;
  rows: RemoteRow[];
  entries: WorkspaceRow[];
  selectEntry(row: WorkspaceRow, trigger: HTMLButtonElement): void;
  local(): void;
  close(): void;
  select(row: RemoteRow, trigger: HTMLButtonElement): void;
  more: boolean;
  cycle(): void;
};
const Context = createContext<Workspace | null>(null);
export const useConnectedWorkspace = () => useContext(Context);

export function RemoteWorkspaceProvider({ ports, children, mode = 'Chat', archived = false, localId, transferEnabled }: {
  ports: ConsumerReaderPorts | null;
  children: ReactNode;
  archived?: boolean;
  mode?: ReaderMode;
  localId?: string | object | null;
  transferEnabled?: boolean;
}) {
  const { reader, state } = useConsumerReader(ports, mode);
  const [offset, setOffset] = useState(0);
  const available = state.choices.filter(c => !c.local && c.available);
  const limit = connectReaderLimits.targets;
  const start = offset < available.length ? offset : 0;
  const active = state.panels.find(p => p.viewing && p.archived === archived);
  const draft = !archived && state.drafting ? state.panels.find(p => p.key === state.drafting) : undefined;
  const creating = draft?.key;
  const destinations = state.panels.filter(p => p.canCreate);
  const trigger = useRef<WeakRef<HTMLButtonElement> | null>(null);
  const local = () => {
    reader?.navigate();
    trigger.current = null;
  };
  const lastLocal = useRef(localId);
  useLayoutEffect(() => {
    if (lastLocal.current !== localId || archived && state.drafting) {
      reader?.navigate();
      trigger.current = null;
    }
    lastLocal.current = localId;
  }, [reader, localId, archived, state.drafting]);

  useEffect(() => {
    if (!reader || reader.getSnapshot() !== state || state.phase !== 'ready' || !state.choices.length) return;
    const targets = state.choices.filter(c => !c.local && c.available).slice(start, start + limit);
    for (const p of state.panels) {
      if (!targets.some(c => c.id === p.instanceId)) reader.close(p.key);
      else if (p.archived !== archived && p.phase === 'ready' && !p.passive) reader.filter(p.key, archived);
    }
    for (const c of targets) {
      const current = reader.getSnapshot();
      if (current.choices.some(item => item.id === c.id && item.available && !item.local)
        && !current.panels.some(p => p.instanceId === c.id)) reader.open(c.id, true, archived);
    }
  }, [reader, state, archived, start, limit]);

  const entries = useMemo(() => state.panels.flatMap(panel => {
    const response = panel.catalog.page?.response;
    if (response?.operation !== 'workspace.list') return [];
    return response.result.items.map(entry => ({
      id: JSON.stringify([mode, panel.instanceId, entry.entry_id]), panel, entry,
    }));
  }), [mode, state]);
  const rows = useMemo(() => state.panels.flatMap(panel => {
    if (panel.archived !== archived || panel.catalog.page?.response.operation !== 'conversations.catalog') return [];
    const cards = panel.catalog.page.response.result.items as ContentConversationCard[];
    return cards.map(card => ({
      kind: 'remote' as const, id: JSON.stringify([panel.instanceId, card.ref.conversation_id]), card, panel,
    }));
  }), [archived, state]);
  const interaction = useRemoteInteraction(reader, active);
  const startChat = (key: string) => {
    if (!destinations.some(p => p.key === key)) return;
    trigger.current = null;
    reader?.navigate({ kind: 'draft', key });
  };
  const value = reader ? {
    state, reader, active, rows, entries, local, creating, destinations, startChat, ...interaction,
    selectEntry: ({ panel, entry }: WorkspaceRow, button: HTMLButtonElement) => {
      trigger.current = new WeakRef(button);
      reader.navigate({ kind: 'entry', key: panel.key, id: entry.entry_id });
    },
    transferPorts: transferEnabled && available.some(c => c.respond) ? ports : null,
    close: () => {
      const button = trigger.current?.deref();
      if (button?.isConnected) button.focus({ preventScroll: true });
      local();
    },
    select: ({ panel, card }: RemoteRow, button: HTMLButtonElement) => {
      trigger.current = new WeakRef(button);
      reader.navigate({ kind: 'conversation', key: panel.key, ref: card.ref });
    },
    more: available.length > limit,
    cycle: () => setOffset(start + limit >= available.length ? 0 : start + limit),
  } : null;
  const target = active ?? draft;
  const navigation = target ? {
    selection: {
      mode: mode === 'Operate' ? 'Implement' as const : mode,
      targetId: target.instanceId,
      entityId: mode === 'Chat' ? active?.selected?.ref.conversation_id : active?.entry?.entry_id,
    },
    hasArchitectGraph: mode === 'Architect' && Boolean(active?.design),
    newConversation: target.canCreate && !target.archived ? () => startChat(target.key) : undefined,
    stop: interaction.stopAction?.stopping ? undefined : interaction.stopAction?.stop,
  } : null;
  return <WorkspaceNavigationContext.Provider value={navigation}>
    <Context.Provider value={value}>{children}</Context.Provider>
  </WorkspaceNavigationContext.Provider>;
}

export function useProtectedText(panel: ReaderPanel) {
  const ref = useRef<HTMLDivElement>(null);
  const disabled = panel.passive || panel.phase !== 'ready';
  useEffect(() => {
    if (!disabled) return;
    const selection = window.getSelection();
    const element = ref.current;
    if (selection && element && Array.from({ length: selection.rangeCount }, (_, i) =>
      selection.getRangeAt(i)).some(range => range.intersectsNode(element))) selection.removeAllRanges();
  }, [disabled]);
  const guard = (e: React.SyntheticEvent) => { if (disabled) e.preventDefault(); };
  return { ref, onCopyCapture: guard, onCutCapture: guard, onDragStartCapture: guard,
    onKeyDownCapture: (e: React.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && ['c','x','a'].includes(e.key.toLowerCase())) guard(e);
    } };
}

const remoteStatus = {
  generating: 'running', user_request: 'awaiting_response', tool_approval: 'blocked', error: 'failed', unknown: 'unknown',
} as const;

export function RemoteConversationItem({ row, query }: { row: RemoteRow; query?: string }) {
  const remote = useConnectedWorkspace();
  const { card, panel } = row;
  const selected = remote?.active?.key === panel.key && panel.selected?.ref.conversation_id === card.ref.conversation_id;
  const protectedText = useProtectedText(panel);
  const { t } = useTranslation();
  const disabled = panel.passive || panel.phase !== 'ready';
  const status = !disabled && card.attention !== 'none'
    ? { state: remoteStatus[card.attention], label: t(`settings.connectReader.attention.${card.attention}`) }
    : undefined;
  return <div {...protectedText}>
    <ConversationRow title={card.title} description={card.description} updatedAt={card.updated_at}
      computer={panel.label || t('common.offline')} selected={selected} disabled={disabled}
      pinned={card.pinned} unread={card.unread} status={status} query={query}
      onActivate={event => remote?.select(row, event.currentTarget)} />
  </div>;
}

function PageActions({ panel, kind }: { panel: ReaderPanel; kind: 'catalog' | 'detail' }) {
  const { t } = useTranslation();
  const remote = useConnectedWorkspace();
  const reader = remote?.reader;
  const row = panel[kind], page = row.page?.response.result.page;
  const catalog = kind === 'catalog';
  const unavailable = panel.error || row.error;
  if (!reader || panel.passive || (!unavailable && !page?.next_cursor && !page?.offset && !row.limited)) return null;
  const retryRead = !panel.error && row.error && !page;
  const canNext = !panel.error && page?.next_cursor && !row.limited;
  const disabled = row.busy || panel.phase !== 'ready';
  return <div className="flex flex-wrap items-center justify-center gap-1 px-2 py-1 text-xs text-muted-foreground">
    {catalog && <span className="truncate">{panel.label}</span>}
    {unavailable && <span role="status">{t(`settings.connectReader.errors.${unavailable}`, { defaultValue: t('settings.connectReader.errors.unavailable') })}</span>}
    {canNext && <Button variant="ghost" size="sm" disabled={disabled} onClick={() => reader.next(panel.key, kind)}>
      {t(row.error ? 'common.retry' : catalog || !panel.history ? 'settings.connectReader.next' : 'settings.connectReader.older')}
    </Button>}
    {row.limited && <span>{t('settings.connectReader.limit')}</span>}
    {row.limited && !catalog && panel.history && <Button size="sm" disabled={disabled} onClick={() => reader.restart(panel.key, kind, true)}>{t('settings.connectReader.anchor')}</Button>}
    {panel.error && <Button size="sm" variant="ghost" disabled={row.busy}
      onClick={() => void (panel.retryable ? reader.retry(panel.key) : reader.refresh())}>{t('common.retry')}</Button>}
    {retryRead && <Button size="sm" variant="ghost" disabled={disabled}
      onClick={() => reader.retryRead(panel.key, kind)}>{t('common.retry')}</Button>}
    {!panel.error && (!retryRead || (!catalog && panel.freshAnchor)) && <Button size="sm" variant="ghost" disabled={disabled}
      onClick={() => reader.restart(panel.key, kind)}>
      {t(catalog || !panel.history ? 'settings.connectReader.first' : 'settings.connectReader.latest')}
    </Button>}
  </div>;
}

export function RemoteCatalogActions() {
  const remote = useConnectedWorkspace();
  const { t } = useTranslation();
  if (!remote) return null;
  return <>
    {remote.state.phase === 'ready' && remote.state.panels.filter(panel =>
      remote.reader?.mode === 'Chat' || panel.error !== 'extension_unavailable').map(panel => <PageActions key={panel.key} panel={panel} kind="catalog" />)}
    {remote.state.phase === 'error' && remote.state.error && <span role="status" className="text-xs text-muted-foreground">
      {t(`settings.connectReader.errors.${remote.state.error}`, { defaultValue: t('settings.connectReader.errors.unavailable') })}
    </span>}
    {(remote.state.phase === 'error' || (remote.state.phase === 'ready' && !remote.state.panels.length && remote.state.choices.some(c => !c.local))) && <Button variant="ghost" size="sm" onClick={() => void remote.reader?.refresh()}>
      <RefreshCw size={13} />{t('settings.connectReader.verify')}
    </Button>}
    {remote.more && <Button size="sm" variant="ghost" onClick={remote.cycle}>{t('settings.connectReader.nextMachines')}</Button>}
  </>;
}

export function WorkspaceCenter({ children, compact }: { children: ReactNode; compact?: boolean }) {
  const remote = useConnectedWorkspace();
  const panel = remote?.active;
  const [position, save] = useState<TranscriptPosition | null>(null);
  const localPosition = useMemo(() => ({ position, save }), [position]);
  return <div data-tour-id="center-panel" className={cn('flex-1 h-full min-h-0 min-w-0 overflow-hidden', compact && !panel && !remote?.creating && 'max-sm:hidden')}>
    {remote?.creating && remote.reader ? <NewRemoteConversation key={remote.creating} reader={remote.reader}
      panelKey={remote.creating} destinations={remote.destinations} choose={remote.startChat} close={remote.close} />
      : panel ? <RemoteConversation key={JSON.stringify([panel.key, panel.entry?.entry_id, panel.selected?.ref])} panel={panel} close={remote.close} /> : (
      <TranscriptPositionContext.Provider value={localPosition}>{children}</TranscriptPositionContext.Provider>
    )}
  </div>;
}

function LiveReflection({ reader, panelKey, page }: {
  reader: ConsumerReader; panelKey: string; page: NonNullable<ReaderPanel['detail']['page']>;
}) {
  const [text, setText] = useState('');
  useEffect(() => reader.watchReflection(panelKey, page, setText), [reader, panelKey, page]);
  return text ? <ThinkingBlock content={text} /> : null;
}

function RemoteConversation({ panel, close }: { panel: ReaderPanel; close(): void }) {
  const { t } = useTranslation();
  const guard = useProtectedText(panel);
  const { entry, outgoing } = panel;
  const remote = useConnectedWorkspace();
  const messages = panel.detail.page?.response.result.items as ContentTranscriptMessage[] | undefined;
  const pending = messages?.at(-1)?.content_state === 'pending';
  const generating = !panel.passive && (pending || panel.reply?.blocked === 'generating');
  const showOutgoing = outgoing && !messages?.some(m => m.role === 'user' && m.position >= outgoing.previousTotal);
  const { copiedMessageId, copy } = useMessageCopyFeedback();
  const { scrollContainerRef, separatorState } = useScrollMagnet(generating, [messages, showOutgoing]);
  // The interaction panel changes the transcript height. Wait for the refreshed
  // window before positioning the answer, even when no generation follows.
  const firstMessage = messages?.[0]?.message_id;
  const interactionKey = remote?.question?.key ?? remote?.approval?.key;
  const awaitingAnswer = useRef(false);
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !firstMessage) return;
    if (interactionKey) awaitingAnswer.current = true;
    el.scrollTop = panel.history || interactionKey ? el.scrollHeight : 0;
  }, [firstMessage, panel.history, interactionKey, scrollContainerRef]);
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (el && awaitingAnswer.current && panel.reply && panel.reply.blocked !== 'user_request' && panel.reply.blocked !== 'tool_approval') {
      awaitingAnswer.current = false;
      el.scrollTop = el.scrollHeight;
    }
  }, [panel.reply, scrollContainerRef]);
  return <ChatSurface>
    <ChatConversationPanel {...guard} className={panel.passive ? 'select-none' : undefined}>
      <RemoteChatHeader title={entry?.name || panel.selected?.title || t(outgoing ? 'chat.newConversation' : 'settings.connectReader.conversation')}
        computer={panel.label} close={close}>
        {!panel.reply && !outgoing && !panel.catalog.busy && !panel.detail.busy && <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><LockKeyhole size={13}/>{t('settings.connectReader.readOnly')}</span>}
        {(entry || panel.reply) && !outgoing && !panel.passive && <Button size="sm" variant="ghost" disabled={panel.catalog.busy || panel.phase !== 'ready'}
          aria-label={t('common.refresh')} onClick={() => panel.selected ? remote?.reader?.refreshChat(panel.key) : remote?.reader?.restart(panel.key, 'catalog')}><RefreshCw size={14} /></Button>}
      </RemoteChatHeader>
      {!outgoing && !entry && !panel.selected && !panel.detail.error && !panel.catalog.error && <p role="status" className="p-3 text-xs text-muted-foreground">
        {t(panel.passive ? 'settings.connectReader.phase.locked' : 'settings.connectReader.phase.revalidating')}
      </p>}
      {panel.passive && (panel.selected || entry) && <p role="status" className="p-3 text-xs text-muted-foreground">{t('settings.connectReader.passive')}</p>}
      <ChatTranscript ref={scrollContainerRef} className={cn('flex-1', chatTranscriptPaddingClass)}
        style={{ overflowAnchor: separatorState === 'detached' ? 'none' : undefined }}>
        <ChatTranscriptContent className="space-y-6">
          {entry && !panel.design && <WorkspaceDetails entry={entry} />}
          {panel.catalog.error && !entry && !panel.selected && <PageActions panel={panel} kind="catalog" />}
          {!outgoing && !messages && panel.detail.busy && <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>}
          {panel.freshAnchor && <p className="text-xs text-muted-foreground">{t('settings.connectReader.newCapture')}</p>}
          {!outgoing && messages?.length === 0 && !panel.reply && <p className="text-sm text-muted-foreground">{t('settings.connectReader.emptyWindow')}</p>}
          {messages?.map((message, index) => {
            if (generating && pending && index === messages.length - 1) return null;
            // Remote text must stay inert, including Markdown, tool markup and local references.
            const text = 'text' in message ? message.text : undefined;
            const canCopy = text && !panel.passive && panel.phase === 'ready';
            return <article key={message.message_id} aria-label={t(`settings.connectReader.role.${message.role}`)}
              data-chat-message-role={message.role} data-scroll-magnet-anchor={message.message_id}>
              <ChatTurn role={message.role} padding={canCopy ? undefined : 'p-2'} copied={copiedMessageId === message.message_id}
                onCopy={canCopy ? () => void copy(text, message.message_id) : undefined}>
                <ChatPlainText role={message.role}>
                  {text ?? t(`settings.connectReader.content.${message.content_state}`)}
                </ChatPlainText>
                {message.content_state === 'excerpt' && <p className="mt-1 text-xs text-muted-foreground">{t('settings.connectReader.content.excerpt')}</p>}
                {message.completion !== 'complete' && <p className="mt-1 text-xs text-muted-foreground">{t(`settings.connectReader.completion.${message.completion}`)}</p>}
              </ChatTurn>
            </article>;
          })}
          {showOutgoing && <OutgoingMessage text={outgoing.text} />}
          {generating && <ChatTurn role="assistant" padding="p-2">
            {pending && remote?.reader && panel.detail.page && !panel.detail.busy && panel.phase === 'ready' &&
              <LiveReflection key={JSON.stringify([panel.detail.page.response.result.page.snapshot_id, panel.reply?.interactionRevision])}
                reader={remote.reader} panelKey={panel.key} page={panel.detail.page} />}
            <div role="status" className="flex items-center text-sm text-muted-foreground">
              <span className="sr-only">{t('settings.connectReader.attention.generating')}</span>
              <ChatAssistantActivity />
            </div>
          </ChatTurn>}
        </ChatTranscriptContent>
      </ChatTranscript>
      {!outgoing && <PageActions panel={panel} kind="detail" />}
      {(outgoing || panel.reply) && <ScrollSeparator state={separatorState} />}
      {outgoing ? <SendingFooter />
        : remote?.approval ? <RemoteToolApproval key={remote.approval.key} control={remote.approval} computer={panel.label} />
        : remote?.question ? <RemoteQuestionnaire key={remote.question.key} question={remote.question} />
        : panel.reply && remote?.reader?.outbox && <RemoteChatComposer reader={remote.reader}
        outbox={remote.reader.outbox} stopAction={remote.stopAction} panelKey={panel.key} reply={panel.reply} />}
    </ChatConversationPanel>
  </ChatSurface>;
}

function WorkspaceDetails({ entry }: { entry: ContentWorkspaceEntry }) {
  const { t } = useTranslation();
  const when = (value: string) => formatDate(value, { dateStyle: 'medium', timeStyle: 'short' });
  const fields: [string, string][] = [[t('project.project'), entry.project]];
  if (entry.mode === 'Operate') {
    fields.push(
      [t('agsdl.system', { ns: 'agsdl' }), entry.system + ' · ' + t('agsdl.library.version', { number: entry.version, ns: 'agsdl' })],
      [t('common.status'), t(`agsdl.inbox.status.${entry.status}`, { ns: 'agsdl' })],
      [t('settings.connectReader.threads'), String(entry.thread_count)],
    );
    if (entry.started_at) fields.push([t('settings.connectReader.started'), when(entry.started_at)]);
    if (entry.finished_at) fields.push([t('settings.connectReader.finished'), when(entry.finished_at)]);
  }
  return <dl className="divide-y divide-border/60 border-b border-border/60 text-sm">
    {fields.map(([name, value]) => <div key={name} className="grid grid-cols-[minmax(6rem,30%)_1fr] gap-3 py-3">
      <dt className="text-muted-foreground">{name}</dt><dd className="min-w-0 break-words">{value}</dd>
    </div>)}
  </dl>;
}
