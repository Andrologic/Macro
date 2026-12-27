import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { LockKeyhole, Monitor, Pin, RefreshCw } from 'lucide-react';
import { WorkspaceNavigationContext } from '../../composition/workspaceNavigation';
import { connectReaderLimits } from '../../composition/macroConnectConsumer';
import { useConsumerReader } from '../../hooks/useConsumerReader';
import type { ConsumerReader, ConsumerReaderPorts, ReaderMode, ReaderPanel } from '../../services/macroPilot/consumerReader';
import type { ContentConversationCard, ContentTranscriptMessage, ContentWorkspaceEntry } from '../../services/macroPilot/contentProtocol';
import { TranscriptPositionContext, type TranscriptPosition } from '../chat/transcriptPosition';
import { NewRemoteConversation } from './NewRemoteConversation';
import { OutgoingMessage, RemoteChatComposer, RemoteChatHeader, remoteUserBubble, SendingFooter, useRemoteStop } from './RemoteChatComposer';
import { SpinnerIcon } from '../ui/SpinnerIcon';
import { Button } from '../ui/Button';
import { cn } from '../../utils/cn';
import { formatDate } from '../../i18n/format';

export type RemoteRow = { kind: 'remote'; id: string; card: ContentConversationCard; panel: ReaderPanel };
export type WorkspaceRow = { id: string; entry: ContentWorkspaceEntry; panel: ReaderPanel };
type Workspace = ReturnType<typeof useConsumerReader> & {
  active?: ReaderPanel;
  stopAction?: ReturnType<typeof useRemoteStop>;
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
  const stopAction = useRemoteStop(reader, active);
  const startChat = (key: string) => {
    if (!destinations.some(p => p.key === key)) return;
    trigger.current = null;
    reader?.navigate({ kind: 'draft', key });
  };
  const value = reader ? {
    state, reader, active, rows, entries, local, creating, destinations, startChat, stopAction,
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
    newConversation: target.canCreate && !target.archived ? () => startChat(target.key) : undefined,
    stop: stopAction?.stopping ? undefined : stopAction?.stop,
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

export function RemoteConversationItem({ row }: { row: RemoteRow }) {
  const remote = useConnectedWorkspace();
  const { card, panel } = row;
  const selected = remote?.active?.key === panel.key && panel.selected?.ref.conversation_id === card.ref.conversation_id;
  const protectedText = useProtectedText(panel);
  const { t } = useTranslation();
  return <div {...protectedText}>
    <button type="button" onClick={e => remote?.select(row, e.currentTarget)} aria-current={selected || undefined}
      disabled={panel.passive || panel.phase !== 'ready'}
      className={cn('flex w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left focus-visible:ring-2 focus-visible:ring-primary/40 disabled:select-none',
        selected ? 'bg-primary/10 border-primary/30' : 'border-transparent hover:enabled:bg-accent')}>
      <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', selected ? 'bg-primary/20 text-primary' : 'bg-muted text-muted-foreground')}>
        <Monitor size={14} aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{card.title}</span>
          {card.pinned && <Pin size={10} className="shrink-0 text-primary" aria-hidden />}
          {card.unread && <span className="size-2 shrink-0 rounded-full bg-primary" aria-label={t('settings.connectReader.unread')} />}
        </span>
        <span className="mt-1.5 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate">{panel.label || t('settings.connectReader.phase.offline')}</span>
          <span className="shrink-0 text-muted-foreground/70">{formatDate(card.updated_at)}</span>
        </span>
        {card.attention !== 'none' && <span className="text-xs text-primary">{t(`settings.connectReader.attention.${card.attention}`)}</span>}
      </span>
    </button>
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
  const canNext = page?.next_cursor && !row.limited;
  return <div className="flex flex-wrap items-center justify-center gap-1 px-2 py-1 text-xs text-muted-foreground">
    {catalog && <span className="truncate">{panel.label}</span>}
    {unavailable && <span role="status">{t(`settings.connectReader.errors.${unavailable}`, { defaultValue: t('settings.connectReader.errors.unavailable') })}</span>}
    {canNext && <Button variant="ghost" size="sm" disabled={row.busy || panel.phase !== 'ready'} onClick={() => reader.next(panel.key, kind)}>
      {t(catalog || !panel.history ? 'settings.connectReader.next' : 'settings.connectReader.older')}
    </Button>}
    {row.limited && <span>{t('settings.connectReader.limit')}</span>}
    {row.limited && !catalog && panel.history && <Button size="sm" disabled={row.busy || panel.phase !== 'ready'} onClick={() => reader.restart(panel.key, kind, true)}>{t('settings.connectReader.anchor')}</Button>}
    <Button size="sm" variant="ghost" disabled={row.busy || (!panel.error && panel.phase !== 'ready')} onClick={() => {
      if (panel.error && panel.retryable) void reader.retry(panel.key);
      else if (panel.error) void reader.refresh();
      else reader.restart(panel.key, kind);
    }}>{t(unavailable ? 'common.retry' : catalog || !panel.history ? 'settings.connectReader.first' : 'settings.connectReader.latest')}</Button>
  </div>;
}

export function RemoteCatalogActions() {
  const remote = useConnectedWorkspace();
  const { t } = useTranslation();
  if (!remote) return null;
  return <>
    {remote.state.phase === 'ready' && remote.state.panels.filter(panel =>
      remote.reader?.mode === 'Chat' || panel.error !== 'extension_unavailable').map(panel => <PageActions key={panel.key} panel={panel} kind="catalog" />)}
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
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => reader.watchReflection(panelKey, page, setText), [reader, panelKey, page]);
  useEffect(() => {
    const el = content.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  return text ? <div ref={content} className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border pl-3 leading-relaxed">
    {text}
  </div> : null;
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
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroll.current;
    if (el) el.scrollTop = panel.history || showOutgoing ? el.scrollHeight : 0;
  }, [messages, panel.history, showOutgoing]);
  return <div {...guard} className={cn('flex h-full min-w-0 flex-col bg-background', panel.passive && 'select-none')}>
    <RemoteChatHeader title={entry?.name || panel.selected?.title || t(outgoing ? 'chat.newConversation' : 'settings.connectReader.conversation')}
      computer={panel.label} close={close}>
      {!panel.reply && !outgoing && !panel.catalog.busy && !panel.detail.busy && <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><LockKeyhole size={13}/>{t('settings.connectReader.readOnly')}</span>}
      {(entry || panel.reply) && !outgoing && !panel.passive && <Button size="sm" variant="ghost" disabled={panel.catalog.busy || panel.phase !== 'ready'}
        aria-label={t('common.refresh')} onClick={() => entry ? remote?.reader?.restart(panel.key, 'catalog') : remote?.reader?.refreshChat(panel.key)}><RefreshCw size={14} /></Button>}
    </RemoteChatHeader>
    {!outgoing && !entry && !panel.selected && !panel.detail.error && !panel.catalog.error && <p role="status" className="p-3 text-xs text-muted-foreground">
      {t(panel.passive ? 'settings.connectReader.phase.locked' : 'settings.connectReader.phase.revalidating')}
    </p>}
    {panel.passive && (panel.selected || entry) && <p role="status" className="p-3 text-xs text-muted-foreground">{t('settings.connectReader.passive')}</p>}
    <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-6 p-5">
        {entry && <WorkspaceDetails entry={entry} />}
        {panel.catalog.error && !entry && !panel.selected && <PageActions panel={panel} kind="catalog" />}
        {!outgoing && !messages && panel.detail.busy && <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>}
        {panel.freshAnchor && <p className="text-xs text-muted-foreground">{t('settings.connectReader.newCapture')}</p>}
        {!outgoing && messages?.length === 0 && !panel.reply && <p className="text-sm text-muted-foreground">{t('settings.connectReader.emptyWindow')}</p>}
        {messages?.map((m, index) => generating && pending && index === messages.length - 1 ? null : <article key={m.message_id} aria-label={t(`settings.connectReader.role.${m.role}`)}
          className={cn('whitespace-pre-wrap break-words text-sm leading-relaxed', m.role === 'user' && remoteUserBubble)}>
          {'text' in m ? m.text : t(`settings.connectReader.content.${m.content_state}`)}
          {m.content_state === 'excerpt' && <p className="mt-1 text-xs text-muted-foreground">{t('settings.connectReader.content.excerpt')}</p>}
          {m.completion !== 'complete' && <p className="mt-1 text-xs text-muted-foreground">{t(`settings.connectReader.completion.${m.completion}`)}</p>}
        </article>)}
        {showOutgoing && <OutgoingMessage text={outgoing.text} />}
        {generating && <div className="text-sm text-muted-foreground">
          <div role="status" className="flex items-center gap-2">
            <SpinnerIcon size={14} />{t('settings.connectReader.attention.generating')}
          </div>
          {pending && remote?.reader && panel.detail.page && !panel.detail.busy && panel.phase === 'ready' &&
            <LiveReflection key={JSON.stringify([panel.detail.page.response.result.page.snapshot_id, panel.reply?.interactionRevision])}
              reader={remote.reader} panelKey={panel.key} page={panel.detail.page} />}
        </div>}
      </div>
    </div>
    {!outgoing && <PageActions panel={panel} kind="detail" />}
    {outgoing ? <SendingFooter /> : panel.reply && remote?.reader?.outbox && <RemoteChatComposer reader={remote.reader}
      outbox={remote.reader.outbox} stopAction={remote.stopAction} panelKey={panel.key} reply={panel.reply} />}
  </div>;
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
