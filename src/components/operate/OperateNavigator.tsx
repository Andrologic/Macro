import { useConnectedWorkspace, useProtectedText, type WorkspaceRow } from '../connect/ConnectedWorkspace';
import { matchesLocalSearchQuery } from '../../services/localModeSearch';
import { OperateCardLines, OperateTaskCard } from './OperateRow';
import { operateRunPresentation } from './operateColumnModel';
import { useSyncExternalStore, useRef, useCallback, useEffect, useMemo, type ComponentProps } from 'react';
import {
  isFinishedOperateRun, operateAttentionTier, selectOperateInbox, type OperateThreadRow, type HiddenOperateAgents, type OperateInboxFilter, type OperateRunInput,
} from '../../services/operateInboxModel';
import { matchesOperateRun, useOperateSelection } from '../../services/operateWorkspace';
import { ALL_PROJECTS_FILTER } from '../../services/viewFilterPreferences';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import { OperateQueue, type OperateQueueRow } from './OperateQueue';
import { subscribeOperateInbox, useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { latestServerReads, selectOperateServerRows, type OperateServerInbox } from '../../services/operateServerInbox';
import type { createOperateServerInboxStore } from '../../stores/operateServerInboxStore';
import { selectedServerRow, type ServerTarget } from '../../services/operateServerSelection';
import { OperateServerCard } from './OperateServerCard';
import { useServerTitles } from './useServerTitles';
import { OperateServerRowView, type ServerActions } from './OperateServerRow';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { PanelEmptyState } from '../shared/PanelEmptyState';
import { Skeleton } from '../shared/Skeleton';
import { Icon } from '../ui/Icon';
import { Select } from '../ui/Select';
import { operateRunLabels } from './operateColumnModel';
import { OperateRunRowView } from './OperateRunRows';
import { OperateRunAttentionRowView, OperateThreadRowView } from './OperateAttentionRows';

function RemoteRun({ row }: { row: WorkspaceRow }) {
  const { entry, panel } = row;
  const workspace = useConnectedWorkspace();
  const { t } = useAgsdlTranslation();
  const guard = useProtectedText(panel);
  const button = useRef<HTMLButtonElement>(null);
  if (entry.mode !== 'Operate') return null;
  const status = t(`agsdl.inbox.status.${entry.status}`);
  const caption = [panel.label, status].filter(Boolean).join(' · ');
  const open = () => { if (button.current) workspace?.selectEntry(row, button.current); };
  return <div {...guard} onContextMenu={event => event.stopPropagation()}>
    <OperateTaskCard selected={workspace?.active?.key === panel.key && panel.entry?.entry_id === entry.entry_id}
      openLabel={[entry.name, caption].join(' · ')} openTitle={[entry.name, entry.project, entry.system, caption].join(' · ')} openRef={button}
      onOpen={panel.passive || panel.phase !== 'ready' ? undefined : open}
      badge={<span className="mr-2 flex size-9 shrink-0 items-center justify-center rounded-[5px] bg-muted">
        <Icon name={operateRunPresentation[entry.status].icon} size={16} />
      </span>}>
      <OperateCardLines context={caption} title={entry.name} />
    </OperateTaskCard>
  </div>;
}

function TaskScopeSelect({ icon, ...props }: ComponentProps<typeof Select> & { icon: 'workflow' | 'play' }) {
  return <div className="relative">
    <Icon name={icon} size={14} className="pointer-events-none absolute left-2 top-2 text-muted-foreground" />
    <Select {...props} className="h-8 truncate !rounded-md !border-transparent !bg-transparent !bg-none !py-1 !pl-8 !pr-8 !text-xs hover:!bg-accent focus:!border-primary" />
    <Icon name="chevron-down" size={16} className="pointer-events-none absolute right-2.5 top-2 text-muted-foreground" />
  </div>;
}

export interface OperateColumnProps {
  runs: readonly OperateRunInput[];
  filter: OperateInboxFilter;
  hiddenAgents?: HiddenOperateAgents;
  nowMs: number;
  loading: boolean;
  readFailed: boolean;
  setFilter: (filter: OperateInboxFilter) => void;
  serverInbox?: OperateServerInbox;
  serverActions?: ServerActions;
  onOpenServer?: (target: ServerTarget) => void;
}

/** The column itself: classification comes from `selectOperateInbox`, never from here. */
export function OperateColumn({ runs, filter, hiddenAgents, loading, readFailed, setFilter, nowMs, serverInbox, serverActions, onOpenServer }: OperateColumnProps) {
  const { t, i18n } = useAgsdlTranslation();
  const projectId = useViewFilterStore(state => state.implement.projectId);
  const status = useViewFilterStore(state => state.implement.status);
  const allProjects = projectId === ALL_PROJECTS_FILTER;
  const formatStart = useCallback((time: number) => new Date(time).toLocaleString(i18n.resolvedLanguage), [i18n.resolvedLanguage]);
  const sections = useMemo(() => selectOperateInbox(
    allProjects ? runs : runs.filter(run => (run.projectId ?? run.scope.source.owner.projectId) === projectId),
    filter, nowMs, hiddenAgents, formatStart,
  ), [allProjects, projectId, runs, filter, nowMs, hiddenAgents, formatStart]);
  const projectCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const run of runs) {
      if (isFinishedOperateRun(run.status)) continue;
      const id = run.projectId ?? run.scope.source.owner.projectId;
      counts.set(id, (counts.get(id) ?? 0) + run.threads.length);
    }
    return counts;
  }, [runs]);

  const query = filter.query?.trim() ?? '';
  const scoped = !!(filter.systemId || filter.runKey);
  const filtering = scoped || !!filter.showHidden;
  const selectedRun = filter.runKey && [...sections.active, ...sections.finished].find(run => run.key === filter.runKey);
  const selectRun = (runKey?: string) => setFilter({ ...filter, runKey });
  const runShown = !!selectedRun;
  const onSelectable = useCallback((selectable: boolean) =>
    useOperateInboxStore.setState({ selectable: selectable || runShown }), [runShown]);
  const systemName = sections.systems.find(system => system.id === filter.systemId)?.label ?? filter.systemId;
  const runName = sections.executions.find(run => run.key === filter.runKey)?.label ?? t('agsdl.inbox.filterRun');
  const activeFilters = [];
  if (filter.systemId) activeFilters.push({ label: t('agsdl.inbox.chipSystem', { name: systemName }),
    remove: () => setFilter({ ...filter, systemId: undefined }) });
  if (filter.runKey) activeFilters.push({
    label: selectedRun ? t('agsdl.inbox.filterRun') : runName,
    description: selectedRun ? selectedRun.runLabel : runName, remove: () => selectRun(),
  });
  if (filter.showHidden) activeFilters.push({ label: t('agsdl.inbox.chipHidden'),
    remove: () => setFilter({ ...filter, showHidden: false }) });

  const selection = useOperateSelection();
  const { followedRun } = selection;
  const titles = useServerTitles(serverInbox);
  const rows: OperateQueueRow[] = [];
  if (allProjects && serverInbox) {
    const visible = selectOperateServerRows(serverInbox, filter, nowMs, titles);
    const selected = selection.kind === 'server' ? selectedServerRow(visible, selection.server) : null;
    for (const row of visible) {
      const visibleRun = (id: string) => {
        const run = visible.find(candidate => candidate.kind === 'run'
          && candidate.binding === row.binding && candidate.runId === id);
        return run && { label: run.label, focus: () => document.getElementById(run.key)?.focus() };
      };
      const done = row.kind === 'run' && isFinishedOperateRun(row.status);
      rows.push({ id: 'server:' + row.key, activityAt: row.kind === 'run' ? row.startedAtMs ?? row.observedAtMs : row.observedAtMs,
        priority: row.kind === 'request' ? 0 : row === selected ? 1 : row.kind === 'deployment' ? 4 : done ? 5 : 3,
        status: done ? 'completed' : 'in_progress',
        content: onOpenServer ? <OperateServerCard row={row} open={onOpenServer} selected={row === selected} /> : <OperateServerRowView
          key={row.kind === 'deployment' ? JSON.stringify([row.key, row.binding.session_id, row.binding.generation,
            row.revision, row.mandateId, row.mandateRevision]) : row.key}
          row={row} actions={serverActions}
          visibleRun={visibleRun} /> });
    }
  }
  const workspace = useConnectedWorkspace();
  if (allProjects && !filtering) {
    for (const row of workspace?.entries ?? []) {
      const { entry, panel } = row;
      if (entry.mode !== 'Operate' || !matchesLocalSearchQuery(query, [entry.name, entry.project, entry.system, panel.label])) continue;
      const done = isFinishedOperateRun(entry.status);
      const time = entry.finished_at ?? entry.started_at;
      rows.push({ id: row.id, priority: done ? 5 : 3, status: done ? 'completed' : 'in_progress',
        activityAt: time ? Date.parse(time) : undefined, content: <RemoteRun row={row} /> });
    }
  }
  const completed = new Set(sections.finished.map(run => run.key));
  // Identical titles across executions need an equally visible run name.
  const ownerByTitle = new Map<string, string>();
  const repeated = new Set<string>();
  const track = (title: string, key: string) => {
    const owner = ownerByTitle.get(title);
    if (owner && owner !== key) repeated.add(title);
    else ownerByTitle.set(title, key);
  };
  if (!filter.runKey) {
    for (const run of [...sections.active, ...sections.finished]) {
      for (const thread of run.threads) track(thread.taskLabel || thread.agentLabel, run.key);
    }
    for (const item of sections.attention) {
      if (item.kind === 'runAttention' && item.taskLabel) track(item.taskLabel, item.run.key);
    }
  }
  const listed = new Set<string>();
  const represented = new Set<string>();
  const addThread = (thread: OperateThreadRow, priority: number) => {
    if (listed.has(thread.key)) return;
    listed.add(thread.key);
    represented.add(thread.runKey);
    const done = completed.has(thread.runKey) || (thread.idle === 'done' && !thread.reason);
    rows.push({ id: 'thread:' + thread.key, priority, activityAt: thread.activityAtMs ?? undefined, deadline: thread.responseDeadlineMs,
      status: thread.reason === 'snoozed' ? 'snoozed' : done ? 'completed' : 'in_progress',
      content: <OperateThreadRowView thread={thread} runFinished={done}
        distinguish={repeated.has(thread.taskLabel || thread.agentLabel)}
        onFilterRun={filter.runKey ? undefined : () => selectRun(thread.runKey)} /> });
  };
  // A question, a snooze and the normal instance all point at the same conversation.
  for (const item of sections.attention) {
    if (item.kind === 'thread') addThread(item, operateAttentionTier(item));
    if (item.kind === 'runAttention') {
      represented.add(item.run.key);
      if (item.reason === 'finished' && selectedRun) continue;
      rows.push({ id: 'request:' + item.key, priority: operateAttentionTier(item),
        status: item.reason === 'finished' ? 'completed' : 'in_progress',
        deadline: item.responseDeadlineMs, activityAt: item.run.finishedAtMs ?? item.run.startedAtMs ?? undefined,
        content: <OperateRunAttentionRowView item={item} distinguish={!!item.taskLabel && repeated.has(item.taskLabel)}
          onFilterRun={filter.runKey ? undefined : () => selectRun(item.run.key)} /> });
    }
  }
  for (const thread of sections.snoozed) addThread(thread, 3);
  for (const run of [...sections.active, ...sections.finished]) {
    const done = completed.has(run.key);
    // During live follow-up, keep the current work near the top without changing
    // the filter. Requests with a deadline still take precedence in the queue.
    const live = followedRun && !filter.runKey && run.status === 'active' && !run.stale && matchesOperateRun(followedRun, run);
    for (const thread of run.threads) {
      addThread(thread, done || thread.idle === 'done' ? 5 : live && !thread.idle ? 0 : 3);
    }
    if (!selectedRun && !represented.has(run.key)) {
      rows.push({ id: 'run:' + run.key, priority: done ? 5 : 3, status: done ? 'completed' : 'in_progress',
        activityAt: (run.finishedAtMs ?? run.startedAtMs) ?? undefined, content: <OperateRunRowView run={run} nowMs={nowMs} /> });
    }
  }

  const executionNames = new Map<string, number>();
  for (const run of sections.executions) executionNames.set(run.label, (executionNames.get(run.label) ?? 0) + 1);
  const filters = <>
    {sections.systems.length > 1 && <TaskScopeSelect icon="workflow" aria-label={t('agsdl.inbox.filterSystem')}
      value={filter.systemId ?? ''} onChange={event => setFilter({ ...filter, systemId: event.target.value || undefined, runKey: undefined })}>
      <option value="">{t('agsdl.inbox.allSystems')}</option>
      {sections.systems.map(system => <option key={system.id} value={system.id}>{system.label}</option>)}
    </TaskScopeSelect>}
    <TaskScopeSelect icon="play" data-operate-run-filter aria-label={t('agsdl.inbox.filterRun')}
      value={filter.runKey ?? ''} onChange={event => selectRun(event.target.value || undefined)}>
      <option value="">{t('agsdl.inbox.allRuns')}</option>
      {sections.executions.map(run => <option key={run.key} value={run.key}>
        {[run.label, operateRunLabels(run.system, run.label).full !== run.label && run.system, run.machine, executionNames.get(run.label)! > 1 && run.startedAtMs !== null && formatStart(run.startedAtMs)].filter(Boolean).join(' · ')}
      </option>)}
    </TaskScopeSelect>
    {(filter.showHidden || runs.some(run => hiddenAgents?.(run.scope).size)) && <button role="checkbox" type="button" aria-checked={!!filter.showHidden}
      onClick={() => setFilter({ ...filter, showHidden: !filter.showHidden })}
      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent">
      <Icon name="eye" size={14} className="text-muted-foreground" />
      <span className="flex-1">{t('agsdl.inbox.showHidden')}</span>
      <Icon name={filter.showHidden ? 'check-square' : 'square'} size={14} className={filter.showHidden ? 'text-primary' : 'text-muted-foreground'} />
    </button>}
  </>;
  const partial = allProjects && serverInbox && !filter.systemId && !filter.runKey
    ? [...latestServerReads(serverInbox).values()].filter(({ snapshot }) => snapshot.runsTruncated
      && snapshot.rights.state === 'granted' && snapshot.rights.permissions.includes('runs.read')) : [];
  const summary = <>
    {partial.map(({ snapshot }) => <div key={JSON.stringify([snapshot.origin, snapshot.rights.account_id,
      snapshot.rights.instance_id, snapshot.space_id])} className="px-3 py-1 text-[11px] text-muted-foreground">
      {snapshot.serverLabel} · {t('agsdl.inbox.server.partialHistory')}
    </div>)}
    {readFailed && <div role="alert" className="m-2 rounded-md bg-destructive/10 px-2 py-1.5 text-[11px] text-foreground">{t('agsdl.run030.readFailed')}</div>}
    {selectedRun && <div className="shrink-0 px-2 pt-1">
      <OperateRunRowView key={selectedRun.key} run={selectedRun} nowMs={nowMs} />
    </div>}
  </>;
  const empty = loading && !runs.length
    ? <div role="status" aria-label={t('agsdl.run030.loading')} className="space-y-1.5 p-2">
        {[0, 1, 2, 3].map(index => <Skeleton key={index} className="h-10" />)}</div>
    : selectedRun && !query && status === 'all' && !selectedRun.threads.length
      ? <></>
    : query || filtering || !allProjects || status !== 'all'
      ? <div role="status" className="mx-2 mt-8 text-center">
          <p className="text-xs text-muted-foreground">{query
            ? t('agsdl.inbox.noResultsQuery', { query }) : t('agsdl.inbox.noResultsFilters')}</p>
          {query && <button type="button" className="mt-2 rounded text-xs text-primary hover:underline"
            onClick={() => setFilter({ ...filter, query: undefined })}>{t('common.clearSearch', { ns: 'translation' })}</button>}
        </div>
      : <PanelEmptyState compact icon="list-todo" description={t('implement.noTasks', { ns: 'translation' })} />;
  return <nav className="h-full min-h-0" aria-label={t('implement.tasks', { ns: 'translation' })}>
    <OperateQueue showRemote={allProjects && !filtering} {...{ rows, activeFilters, filters, summary, empty, projectCounts, onSelectable }}
      clearFilters={() => setFilter({ query: filter.query })}
      query={filter.query ?? ''} onQuery={value => setFilter({ ...filter, query: value || undefined })}
      onProjectChange={() => setFilter({ ...filter, systemId: undefined, runKey: undefined })} />
  </nav>;
}

interface OperateServer {
  inbox: ReturnType<typeof createOperateServerInboxStore>['inbox'];
  stream: ServerActions;
}

const noSubscription = () => () => {};
const noSnapshot = () => undefined;

export default function OperateNavigator({ server, onOpenServer }: { server?: OperateServer; onOpenServer?: OperateColumnProps['onOpenServer'] }) {
  const serverInbox = useSyncExternalStore(server?.inbox.subscribe ?? noSubscription, server?.inbox.getState ?? noSnapshot);
  const state = useOperateInboxStore();
  useEffect(subscribeOperateInbox, []);
  // The shared clock moves once a minute. A newer inventory would look like one
  // from the future, whose commands stay unavailable until the next tick.
  useEffect(() => {
    if (!serverInbox?.reads.length) return;
    const tick = () => useOperateInboxStore.setState({ nowMs: Date.now() });
    tick();
    const ahead = Math.max(...serverInbox.reads.map(read => read.snapshot.observedAtMs)) - Date.now();
    if (!(ahead > 0 && ahead < 60_000)) return;
    const timer = setTimeout(tick, ahead);
    return () => clearTimeout(timer);
  }, [serverInbox]);
  return <OperateColumn runs={state.runs} filter={state.filter} hiddenAgents={state.hiddenAgents} nowMs={state.nowMs}
    serverInbox={serverInbox} serverActions={server?.stream} onOpenServer={onOpenServer}
    loading={state.loading} readFailed={state.readFailed} setFilter={state.setFilter} />;
}
