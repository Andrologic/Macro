import { TaskConversation } from './TaskConversation';
import { ChatConversationHeader, ChatConversationPanel } from '../chat/ChatLayout';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { taskAgentEnabled } from '../../services/operateAgent/task';
import { serverTask } from '../../services/operateAgent/server';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { selectOperateServerRows, type OperateServerRow } from '../../services/operateServerInbox';
import { selectedServerRow, serverTarget, sameServerBinding, type ServerTarget } from '../../services/operateServerSelection';
import { closeServerItem, openServerItem, operateSelectionSnapshot } from '../../services/operateWorkspace';
import { useMacroServerStore, type OperateServerConnection } from '../../stores/useMacroServerStore';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { OperateServerRowView } from './OperateServerRow';
import { useServerTitles } from './useServerTitles';

type RunRow = Extract<OperateServerRow, { kind: 'run' }>;
type RequestRow = Extract<OperateServerRow, { kind: 'request' }>;

export function taskRequests(row: OperateServerRow, rows: OperateServerRow[], target: ServerTarget) {
  if (row.kind === 'request') return [row];
  // Resolving one question must never redirect an answer to a sibling.
  if (target.kind === 'request' || row.kind === 'receipt') return [];
  return rows.filter((item): item is RequestRow => item.kind === 'request' && item.binding === row.binding &&
    (row.kind === 'deployment' ? item.deploymentId === row.deploymentId : item.runId === row.runId));
}

function RelatedItems({ row, rows }: { row: OperateServerRow; rows: OperateServerRow[] }) {
  const { t, i18n } = useAgsdlTranslation();
  const related = rows.filter(item => item.binding === row.binding && item.key !== row.key);
  const runs = related.filter((item): item is RunRow => item.kind === 'run');
  const link = (item: OperateServerRow, label: string) => <button key={item.key} type="button"
    className="flex min-h-9 w-full items-center justify-between gap-3 rounded px-2 py-1 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
    onClick={() => openServerItem(serverTarget(item))}>
    <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    <Icon name="chevron-right" className="shrink-0 text-muted-foreground" size={14} />
  </button>;
  if (row.kind === 'deployment') {
    // Older inventories attest only an active run or the run of our receipt.
    // Titles and the order in which the list arrived are never identifiers.
    const history = runs.filter(run => run.deploymentId === row.deploymentId || (!run.deploymentId
      && (run.runId === row.activeRun?.id || run.runId === row.launch?.runId)))
      .sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0));
    if (!history.length) return null;
    const showRun = (run: RunRow) => link(run, [t(`agsdl.inbox.status.${run.status}`), run.version && 'v' + run.version,
      run.startedAtMs !== undefined ? new Date(run.startedAtMs).toLocaleString(i18n.resolvedLanguage) : run.label,
    ].filter(Boolean).join(' · '));
    return <section className="space-y-1 border-t border-border pt-4">
      <h3 className="mb-1 text-sm font-semibold">{t('agsdl.inbox.server.panel.history')}</h3>
      {history.slice(0, 3).map(showRun)}
      {history.length > 3 && <details>
        <summary className="cursor-pointer py-1 text-sm">{t('agsdl.inbox.server.panel.older')}</summary>
        {history.slice(3).map(showRun)}
      </details>}
    </section>;
  }
  if (row.kind === 'run') {
    const questions = related.filter(item => item.kind === 'request' && item.runId === row.runId);
    const deployment = related.find(item => item.kind === 'deployment' && item.deploymentId === row.deploymentId);
    if (!questions.length && !deployment) return null;
    return <nav className="space-y-1 border-t border-border pt-2">
      {questions.map(item => item.kind === 'request' && link(item,
        [t(`agsdl.inbox.reason.${item.reason}`), item.title || t(`agsdl.inbox.untitled.${item.reason}`)].join(' · ')))}
      {deployment && link(deployment, t('agsdl.inbox.server.panel.deployment') + ' · ' + deployment.label)}
    </nav>;
  }
  const run = runs.find(item => item.runId === (row.kind === 'request' ? row.runId : row.control.run_id));
  return run && link(run, t('agsdl.inbox.server.detail.open') + ' · ' + run.label);
}

function ServerContent({ connection, target }: { connection: OperateServerConnection; target: ServerTarget }) {
  const { t, i18n } = useAgsdlTranslation();
  const inbox = useSyncExternalStore(connection.inbox.subscribe, connection.inbox.getState);
  const titles = useServerTitles(inbox);
  const now = useOperateInboxStore(state => state.nowMs);
  const rows = selectOperateServerRows(inbox, {}, Math.max(now, Date.now()), titles);
  const row = selectedServerRow(rows, target);
  const current = inbox.current.some(binding => sameServerBinding(binding, target.binding));
  const [details, setDetails] = useState(false);
  const [reading, setReading] = useState(!row && current);
  useEffect(() => connection.watch(), [connection]);
  useEffect(() => {
    if (!reading) return;
    if (!current) { setReading(false); return; }
    let live = true;
    const finish = () => { if (live) setReading(false); };
    void connection.stream.refresh().then(finish, finish);
    return () => { live = false; };
  }, [reading, current, connection]);

  if (!row) return <div className="space-y-3">
    <p role="status" className="text-sm">{t(current && reading ? 'agsdl.inbox.server.detail.loading' : 'agsdl.inbox.server.panel.missing')}</p>
    {current && !reading && <Button variant="secondary" size="sm" onClick={() => setReading(true)}>{t('agsdl.retry')}</Button>}
  </div>;

  const task = taskAgentEnabled ? serverTask(connection, target) : undefined;
  if (task && !details) {
    const questions = taskRequests(row, rows, target);
    const question = questions.length === 1 ? questions[0] : undefined;
    return <ChatConversationPanel>
      <ChatConversationHeader title={row.label} subtitle={row.serverLabel} icon={<Icon name="server" size={16} />}>
        <PanelHeaderIconButton icon="list-todo" label={t('agsdl.taskAgent.controls')} onClick={() => setDetails(true)} />
      </ChatConversationHeader>
      <TaskConversation key={task.scope} task={task} responding={!!questions.length} read={() => {
        const selection = operateSelectionSnapshot();
        if (selection.kind !== 'server' || selection.server !== target || useMacroServerStore.getState().operate !== connection) return;
        return serverTask(connection, target);
      }}>
        {question ? <OperateServerRowView expanded row={question} actions={connection.stream}
          key={JSON.stringify([question.key, question.reason, question.version, question.title])} />
          : questions.length > 1 && <div className="space-y-2 text-sm">
            <p>{t('agsdl.taskAgent.choose')}</p>
            {questions.map((item, index) => <button key={item.key} type="button" className="block text-left underline"
              onClick={() => openServerItem(serverTarget(item))}>
              {index + 1} · {t(`agsdl.inbox.reason.${item.reason}`)} · {item.title || item.threadId}
            </button>)}
          </div>}
      </TaskConversation>
    </ChatConversationPanel>;
  }
  const kind = row.kind === 'request' ? t(`agsdl.inbox.reason.${row.reason}`) : t(`agsdl.inbox.server.panel.${row.kind}`);
  const visibleRun = (id: string) => {
    const run = rows.find(item => item.kind === 'run' && item.binding === row.binding && item.runId === id);
    return run && { label: run.label, focus: () => openServerItem(serverTarget(run)) };
  };
  const key = row.kind === 'deployment' ? [row.key, row.revision, row.mandateId, row.mandateRevision] : [row.key];
  const timestamp = (ms: number) => new Date(ms).toLocaleString(i18n.resolvedLanguage, { timeZoneName: 'short' });
  return <div className="space-y-5 overflow-y-auto">
    {task && <Button size="sm" variant="ghost" onClick={() => setDetails(false)}>{t('agsdl.taskAgent.chat')}</Button>}
    <header className="space-y-2 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Icon name="server" size={14} /><span>{row.serverLabel} · {kind}</span>
        {row.offline && !row.refreshing && <strong role="status" className="text-foreground">{t('agsdl.inbox.server.offline')}</strong>}
      </div>
      <h2 className="text-lg font-semibold leading-snug">{row.label}
        {row.kind !== 'receipt' && row.version !== undefined && <span className="text-muted-foreground"> · v{row.version}</span>}
      </h2>
      {(row.kind === 'run' || row.kind === 'request') && <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {row.kind === 'run' && <strong className="text-foreground">{t(`agsdl.inbox.status.${row.status}`)}</strong>}
        {row.startedAtMs !== undefined ? <span>{t('agsdl.inbox.server.panel.started', { time: timestamp(row.startedAtMs) })}</span>
          : <span>{t('agsdl.inbox.server.panel.noContext')}</span>}
        <span>{t('agsdl.inbox.server.panel.noUsage')}</span>
      </div>}
    </header>
    {row.kind === 'run' && <RelatedItems row={row} rows={rows} />}
    <OperateServerRowView key={JSON.stringify(key)} row={row} actions={connection.stream} visibleRun={visibleRun} expanded />
    {row.kind !== 'run' && <RelatedItems row={row} rows={rows} />}
    <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
      <span>{t('agsdl.inbox.server.panel.synced', { time: timestamp(row.observedAtMs) })}</span>
      <Button variant="ghost" size="sm" onClick={() => setReading(true)} disabled={reading}
        leftIcon={<Icon name="refresh-cw" size={13} />}>{t('agsdl.inbox.server.panel.refresh')}</Button>
    </footer>
  </div>;
}

export default function OperateServerPanel({ target }: { target: ServerTarget }) {
  const { t } = useAgsdlTranslation();
  const connection = useMacroServerStore(state => state.operate);
  const pane = useRef<HTMLElement>(null);
  useEffect(() => {
    if (pane.current) {
      pane.current.scrollTop = 0;
      pane.current.focus({ preventScroll: true });
    }
  }, [target]);
  const back = () => {
    const navigator = document.querySelector<HTMLElement>('[data-operate-navigator]');
    const selected = navigator?.querySelector<HTMLElement>('[data-operate-server] [aria-current="page"]');
    closeServerItem();
    // A project or a search may have hidden the card before Architect opened it.
    (selected ?? navigator?.querySelector<HTMLElement>('input[type="search"], input[data-tour-id="implement-task-search"]') ?? navigator)?.focus();
  };
  return <section ref={pane} tabIndex={-1} aria-label={t('agsdl.inbox.server.panel.title')}
    className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain focus:outline-none">
    <div className={taskAgentEnabled
      ? 'mx-auto flex h-full w-full max-w-4xl flex-col items-stretch gap-2 px-4 py-2 text-foreground [&>button]:self-start'
      : 'mx-auto w-full max-w-3xl space-y-5 px-4 pb-8 pt-3 text-foreground sm:px-6'}>
      <Button variant="ghost" size="sm" leftIcon={<Icon name="arrow-left" size={14} />} onClick={back}>
        {t('agsdl.inbox.server.panel.back')}
      </Button>
      {connection ? <ServerContent key={JSON.stringify(target)} connection={connection} target={target} />
        : <p role="status" className="text-sm">{t('agsdl.inbox.server.panel.missing')}</p>}
    </div>
  </section>;
}
