import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  selectOperateInbox, type HiddenOperateAgents, type OperateInboxFilter, type OperateRunInput,
} from '../../services/operateInboxModel';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { operateMachine, openClassicTasks, openWorkflowRun030, useOperateSelection } from '../../services/operateWorkspace';
import { useTaskStore } from '../../stores/useTaskStore';
import { subscribeOperateInbox, useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { architectSchedule, type ScheduledLaunch } from '../../services/ipc/architectSchedule';
import type { VersionKey } from '../../services/ipc/architectLibrary';
import { OperateScheduleRow } from './OperateScheduleRow';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { PanelEmptyState } from '../shared/PanelEmptyState';
import { Skeleton } from '../shared/Skeleton';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { SearchBar } from '../ui/SearchBar';
import { SidebarMenu, type SidebarMenuPosition } from '../ui/SidebarMenu';
import { OperateRunRowView } from './OperateRunRows';
import { OperateRunAttentionRowView, OperateThreadRowView } from './OperateAttentionRows';
import {
  operateRunExpansionId, operateSectionExpansionId, visibleFinishedRuns, type OperateSectionId,
} from './operateColumnModel';
import { useOperateExpansion } from './useOperateExpansion';

const ClassicTasks = lazy<React.ComponentType>(() => import.meta.env.DEV && import.meta.env.VITE_MACRO_DEMO === 'architect'
  ? import('../../demo/DemoTaskQueue') : import('../tasks/TaskQueue'));
const ArchitectLaunchDialog = lazy(() => import('./ArchitectLaunchDialog'));

const sectionHeaderClass = 'flex h-7 w-full items-center gap-1.5 rounded px-1.5 text-left text-[11px] font-medium text-muted-foreground hover:bg-accent/45 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/70';

function Section({ id, label, count, expanded, onToggle, children }: {
  id: OperateSectionId;
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const arrows = (event: KeyboardEvent) => {
    if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && (event.key === 'ArrowRight') !== expanded) {
      event.preventDefault(); onToggle();
    }
  };
  const bodyId = `operate-section-${id}`;
  return <section aria-labelledby={`${bodyId}-title`} data-operate-section={id}>
    <h3 id={`${bodyId}-title`}>
      <button type="button" aria-expanded={expanded} aria-controls={expanded ? bodyId : undefined} onClick={onToggle} onKeyDown={arrows}
        className={sectionHeaderClass}>
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count > 0 && <span className="text-[10px] tabular-nums text-muted-foreground">{count}</span>}
      </button>
    </h3>
    {expanded && <div id={bodyId} className="mt-0.5 space-y-1">{children}</div>}
  </section>;
}

const mutedLine = 'px-2 py-1 text-[10px] text-muted-foreground';

function FilterChip({ label, remove, onRemove }: { label: string; remove: string; onRemove: () => void }) {
  return <button type="button" onClick={onRemove} title={remove} aria-label={remove}
    className="inline-flex max-w-full items-center gap-1 rounded-full bg-accent px-2 py-0.5 text-[10px] text-foreground hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/70">
    <span className="truncate">{label}</span><Icon name="x" size={10} className="shrink-0" /></button>;
}

export interface OperateColumnProps {
  runs: readonly OperateRunInput[];
  filter: OperateInboxFilter;
  hiddenAgents?: HiddenOperateAgents;
  nowMs: number;
  loading: boolean;
  readFailed: boolean;
  setFilter: (filter: OperateInboxFilter) => void;
  schedules?: readonly ScheduledLaunch[];
  onSchedule?: () => void;
  onEditSchedule?: (schedule: ScheduledLaunch, number: number) => void;
  onRefreshSchedules?: () => void;
}

/** The column itself: classification comes from `selectOperateInbox`, never from here. */
export function OperateColumn({ runs, filter, hiddenAgents, loading, readFailed, setFilter, nowMs, schedules, onSchedule, onEditSchedule, onRefreshSchedules }: OperateColumnProps) {
  const { t, i18n } = useAgsdlTranslation();
  const [searchOpen, setSearchOpen] = useState(() => !!filter.query?.trim());
  const [filterMenu, setFilterMenu] = useState<SidebarMenuPosition | null>(null);
  const [showAllFinished, setShowAllFinished] = useState(false);
  const sections = useMemo(() => selectOperateInbox(runs, filter, nowMs, hiddenAgents,
    time => new Date(time).toLocaleString(i18n.resolvedLanguage), schedules), [runs, filter, nowMs, hiddenAgents, i18n.resolvedLanguage, schedules]);
  const runKeys = useMemo(() => new Set([...sections.active, ...sections.finished].map(run => run.key)), [sections]);
  // Keep the first requests and any time-sensitive decisions in sight.
  const previewCount = sections.attention.reduce((count, item, index) =>
    item.kind !== 'scheduleAttention' && item.responseDeadlineMs !== null ? Math.max(count, index + 1) : count, 3);
  const crowded = sections.attention.length > previewCount;
  const { isExpanded, toggle } = useOperateExpansion(runKeys, crowded);

  const query = filter.query?.trim() ?? '';
  const searching = query.length > 0;
  const filtering = !!filter.systemId || !!filter.showHidden;
  const open = (section: OperateSectionId) => searching || isExpanded(operateSectionExpansionId(section));
  const showAllRequests = filtering || open('attention');
  const attention = showAllRequests ? sections.attention : sections.attention.slice(0, previewCount);
  const runOpen = (key: string) => searching || isExpanded(operateRunExpansionId(key));
  const noMatches = !sections.attention.length && !sections.active.length && !sections.snoozed.length && !sections.finished.length && !sections.scheduled.length;
  const systemName = sections.systems.find(system => system.id === filter.systemId)?.label ?? filter.systemId;
  const finished = visibleFinishedRuns(sections.finished, showAllFinished, searching);
  const closeSearch = () => { setFilter({ ...filter, query: undefined }); setSearchOpen(false); };

  const renderRun = (run: (typeof sections.active)[number]) => <OperateRunRowView key={run.key} run={run} nowMs={nowMs}
    expanded={runOpen(run.key)} onToggle={() => toggle(operateRunExpansionId(run.key))} />;

  const renderSchedule = (schedule: ScheduledLaunch, attention = false) => onEditSchedule && onRefreshSchedules &&
    <OperateScheduleRow key={schedule.id} schedule={schedule} attention={attention} nowMs={nowMs} open={onEditSchedule} refresh={onRefreshSchedules} />;

  const scheduleSection = <Section id="scheduled" label={t('agsdl.inbox.scheduled')} count={sections.scheduled.length}
    expanded={open('scheduled')} onToggle={() => toggle(operateSectionExpansionId('scheduled'))}>
    {sections.scheduled.map(schedule => renderSchedule(schedule))}
    {sections.scheduled.length === 0 && <p className={mutedLine}>{t('agsdl.inbox.scheduledEmpty')}</p>}
  </Section>;

  return <nav className="flex h-full min-h-0 w-full flex-col border-r border-border bg-background"
    aria-label={t('agsdl.shell030.executions')} data-tour-id="operate-executions">
    <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-3"
      onKeyDown={event => { if (event.key === 'Escape' && searchOpen && !event.defaultPrevented) closeSearch(); }}>
      {searchOpen
        ? <SearchBar value={filter.query ?? ''} onChange={value => setFilter({ ...filter, query: value })} placeholder={t('agsdl.inbox.search')}
          className="h-8 min-w-0 flex-1 rounded-md py-1 focus-within:border-border focus-within:ring-0" showClear={false} inputAutoFocus />
        : <div className="flex min-w-0 items-center gap-2">
          <Icon name="workflow" size={15} className="shrink-0 text-primary" />
          <h2 className="truncate text-sm font-semibold text-foreground">{t('agsdl.shell030.executions')}</h2>
        </div>}
      <div className="flex shrink-0 items-center gap-1">
        {!searchOpen && onSchedule && <PanelHeaderIconButton icon="clock" label={t('agsdl.schedule.create')} onClick={onSchedule} />}
        <PanelHeaderIconButton icon={searchOpen ? 'x' : 'search'} pressed={searchOpen} className={searchOpen ? 'h-8 w-8' : undefined}
          label={searchOpen ? t('agsdl.shell030.close') : t('agsdl.inbox.search')}
          onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)} />
        {!searchOpen && <PanelHeaderIconButton icon="list-filter" label={t('agsdl.inbox.filter')} pressed={filtering || !!filterMenu}
          aria-haspopup="menu" aria-expanded={filterMenu !== null}
          onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            setFilterMenu(current => current ? null : { left: rect.right - 208, top: rect.bottom + 4 });
          }} />}
      </div>
    </div>
    {filterMenu && <SidebarMenu position={filterMenu} onClose={() => setFilterMenu(null)} aria-label={t('agsdl.inbox.systemFilter')} className="w-52">
      <p className="px-2 py-1 text-[10px] font-medium text-muted-foreground">{t('agsdl.inbox.filterSystem')}</p>
      {[{ id: undefined, label: t('agsdl.inbox.allSystems') }, ...sections.systems].map(system => {
        const checked = system.id === filter.systemId;
        return <button key={system.id ?? 'all'} role="menuitemradio" type="button" aria-checked={checked}
          onClick={() => { setFilterMenu(null); setFilter({ ...filter, systemId: system.id }); }}
          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent">
          <span className="flex w-[11px] shrink-0">{checked && <Icon name="check" size={11} />}</span>
          <span className="min-w-0 flex-1 truncate">{system.label}</span>
        </button>;
      })}
      <div role="separator" className="my-1 h-px bg-border" />
      <button role="menuitemcheckbox" type="button" aria-checked={!!filter.showHidden}
        onClick={() => { setFilterMenu(null); setFilter({ ...filter, showHidden: !filter.showHidden }); }}
        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent">
        <span className="flex w-[11px] shrink-0">{filter.showHidden && <Icon name="check" size={11} />}</span>
        <span className="min-w-0 flex-1 truncate">{t('agsdl.inbox.showHidden')}</span>
      </button>
    </SidebarMenu>}
    {filtering && <div className="flex shrink-0 flex-wrap gap-1 border-b border-border px-3 py-1.5">
      {filter.systemId && <FilterChip label={t('agsdl.inbox.chipSystem', { name: systemName })}
        remove={t('agsdl.inbox.removeFilter', { filter: t('agsdl.inbox.chipSystem', { name: systemName }) })}
        onRemove={() => setFilter({ ...filter, systemId: undefined })} />}
      {filter.showHidden && <FilterChip label={t('agsdl.inbox.chipHidden')}
        remove={t('agsdl.inbox.removeFilter', { filter: t('agsdl.inbox.chipHidden') })}
        onRemove={() => setFilter({ ...filter, showHidden: false })} />}
    </div>}

    <div tabIndex={0} className="operate-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-4 pt-2.5">
      {readFailed && <div role="alert" className="mx-1 mb-2 rounded-md bg-destructive/10 px-2 py-1.5 text-[11px] text-foreground">{t('agsdl.run030.readFailed')}</div>}
      {loading && !runs.length && !sections.scheduled.length
        ? <div role="status" aria-label={t('agsdl.run030.loading')} className="space-y-1.5 px-1">
          {[0, 1, 2, 3].map(index => <Skeleton key={index} className="h-10" />)}</div>
        : !runs.length && !sections.scheduled.length && !(onSchedule && (searching || filtering))
          ? <>
            <PanelEmptyState compact icon="workflow" title={t('agsdl.inbox.emptyTitle')} description={t('agsdl.inbox.emptyHint')} />
            {onSchedule && scheduleSection}
          </>
          : noMatches && (searching || filtering)
            ? <div role="status" className="mx-2 mt-8 text-center">
              <Icon name="search" size={20} className="mx-auto mb-2 text-muted-foreground/45" />
              <p className="text-xs text-muted-foreground">{searching
                ? t('agsdl.inbox.noResultsQuery', { query }) : t('agsdl.inbox.noResultsFilters')}</p>
              {filtering && <button type="button" className="mt-2 rounded text-[11px] text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/70"
                onClick={() => setFilter({ ...filter, systemId: undefined, showHidden: false })}>{t('agsdl.inbox.clearFilters')}</button>}
            </div>
            : <div className="space-y-3">
              {(sections.attention.length > 0 || !searching) && <section aria-labelledby="operate-section-attention-title" data-operate-section="attention">
                <h3 id="operate-section-attention-title" className="flex h-7 items-center gap-2 px-1.5 text-xs font-semibold text-foreground">
                  <span className="min-w-0 truncate">{t('agsdl.inbox.attention')}</span>
                  {sections.attention.length > 0 && <span className="text-[11px] tabular-nums text-muted-foreground">{sections.attention.length}</span>}
                </h3>
                <div className="mt-1 space-y-0.5">
                  {sections.attention.length === 0 && <p className={mutedLine}>{t('agsdl.inbox.nothingWaiting')}</p>}
                  {attention.map(item => item.kind === 'thread'
                    ? <OperateThreadRowView key={item.key} thread={item} variant="attention" />
                    : item.kind === 'scheduleAttention' ? renderSchedule(item.schedule, true)
                    : <OperateRunAttentionRowView key={item.key} item={item} />)}
                  {crowded && !searching && !filtering && <button type="button" className={sectionHeaderClass}
                    aria-expanded={showAllRequests} onClick={() => toggle(operateSectionExpansionId('attention'))}>
                    <Icon name="chevron-down" className={showAllRequests ? 'rotate-180' : undefined} size={12} />
                    {t(showAllRequests ? 'agsdl.architect.header.less' : 'agsdl.architect.header.showMore')}
                    {!showAllRequests && <span>({sections.attention.length - previewCount})</span>}
                  </button>}
                </div>
              </section>}
              {sections.active.length > 0 && <Section id="active" label={t('agsdl.inbox.active')} count={sections.active.length}
                expanded={open('active')} onToggle={() => toggle(operateSectionExpansionId('active'))}>
                {sections.active.map(renderRun)}
              </Section>}
              {sections.snoozed.length > 0 && <Section id="snoozed" label={t('agsdl.inbox.snoozed')} count={sections.snoozed.length}
                expanded={open('snoozed')} onToggle={() => toggle(operateSectionExpansionId('snoozed'))}>
                {sections.snoozed.map(thread => <OperateThreadRowView key={thread.key} thread={thread} variant="snoozed" />)}
              </Section>}
              {sections.finished.length > 0 && <Section id="finished" label={t('agsdl.inbox.finished')} count={sections.finished.length}
                expanded={open('finished')} onToggle={() => toggle(operateSectionExpansionId('finished'))}>
                {finished.shown.map(renderRun)}
                {finished.older > 0 && <button type="button" onClick={() => setShowAllFinished(true)}
                  className="w-full rounded-md px-2 py-1 text-left text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/70">
                  {t('agsdl.inbox.showOlder', { count: finished.older })}</button>}
              </Section>}
              {(!searching || sections.scheduled.length > 0) && scheduleSection}
            </div>}
    </div>
  </nav>;
}

/** Once a conversation is open, keep the other agents of that run within one click. */
function RunConversations({ input, nowMs, showHidden, hiddenAgents }: {
  input: OperateRunInput; nowMs: number; showHidden?: boolean; hiddenAgents?: HiddenOperateAgents;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const sections = selectOperateInbox([input], { showHidden }, nowMs, hiddenAgents,
    time => new Date(time).toLocaleString(i18n.resolvedLanguage));
  const run = sections.active[0] ?? sections.finished[0];
  const visible = new Set(run.threads.map(thread => thread.key));
  return <nav aria-label={t('agsdl.run030.instances')} data-tour-id="operate-executions"
    className="flex h-full min-h-0 flex-col border-r border-border bg-background">
    <div className="flex h-12 shrink-0 items-center border-b border-border px-2">
      <button type="button" onClick={() => openWorkflowRun030(null)}
        className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <Icon name="chevron-left" size={14} />{t('agsdl.shell030.executions')}
      </button>
    </div>
    <div className="operate-scroll min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
      <OperateRunRowView run={run} nowMs={nowMs} expanded focused />
      {sections.attention.map(item => item.kind === 'runAttention' && item.request
        ? <OperateRunAttentionRowView key={item.key} item={item} focused />
        : item.kind === 'thread' && !visible.has(item.key) && <OperateThreadRowView key={item.key} thread={item} variant="attention" />)}
      {sections.snoozed.map(thread => <OperateThreadRowView key={thread.key} thread={thread} variant="snoozed" />)}
    </div>
  </nav>;
}

export default function OperateNavigator() {
  const state = useOperateInboxStore();
  const { t } = useAgsdlTranslation();
  const selection = useOperateSelection();
  const tasks = selection.kind === 'tasks';
  const target = !tasks && selection.target;
  const focused = target && state.runs.find(run => operateMachine(run.location) === target.machineId &&
    sameHumanScope030(run.scope, target.scope) && (!('snapshotId' in target.scope) || run.scope.snapshotId === target.scope.snapshotId) &&
    (target.conversationId === undefined || run.conversationId === target.conversationId));
  const hasTasks = useTaskStore(state => state.tasks.some(task => task.task_source !== 'agsdl'));
  const [schedules, setSchedules] = useState<ScheduledLaunch[]>([]);
  const [scheduleReadFailed, setScheduleReadFailed] = useState(false);
  const [scheduleWindow, setScheduleWindow] = useState<{ existing?: ScheduledLaunch; version?: VersionKey }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(subscribeOperateInbox, []);
  useEffect(() => {
    let active = true;
    let loading = false;
    const read = async () => {
      if (loading) return;
      loading = true;
      try {
        const schedules = await architectSchedule.list();
        if (active) { setSchedules(schedules); setScheduleReadFailed(false); }
      } catch {
        if (active) setScheduleReadFailed(true);
      } finally {
        loading = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), 5_000);
    return () => { active = false; clearInterval(timer); };
  }, [revision]);
  if (focused && !scheduleWindow) return <RunConversations input={focused} nowMs={state.nowMs}
    showHidden={state.filter.showHidden} hiddenAgents={state.hiddenAgents} />;
  return <div className="flex h-full min-h-0 flex-col">
    {(hasTasks || tasks) && <div className="flex shrink-0 gap-1 border-b border-border p-2 text-xs">
      <button type="button" aria-pressed={!tasks} onClick={() => { if (tasks) openWorkflowRun030(selection.target); }}
        className="flex-1 rounded-md py-1.5 text-muted-foreground hover:bg-accent aria-pressed:bg-primary/15 aria-pressed:font-medium aria-pressed:text-foreground">{t('agsdl.messages030.agents')}</button>
      <button type="button" aria-pressed={tasks} onClick={openClassicTasks}
        className="flex-1 rounded-md py-1.5 text-muted-foreground hover:bg-accent aria-pressed:bg-primary/15 aria-pressed:font-medium aria-pressed:text-foreground">{t('implement.tasks', { ns: 'translation' })}</button>
    </div>}
    <div className="min-h-0 flex-1">
    {tasks ? <Suspense fallback={null}><ClassicTasks /></Suspense> : <OperateColumn runs={state.runs} filter={state.filter} hiddenAgents={state.hiddenAgents} nowMs={state.nowMs}
      loading={state.loading} readFailed={state.readFailed || scheduleReadFailed} setFilter={state.setFilter}
      schedules={schedules} onSchedule={() => setScheduleWindow({})}
      onRefreshSchedules={refresh} onEditSchedule={(existing, number) =>
        setScheduleWindow({ existing, version: { blueprintId: existing.version.blueprintId, number } })} />}
    </div>
    {scheduleWindow
      ? <Suspense fallback={null}><ArchitectLaunchDialog
        key={JSON.stringify([scheduleWindow.existing?.id, scheduleWindow.version])}
        initialVersion={scheduleWindow.version} schedule={{ existing: scheduleWindow.existing, onSaved: refresh }}
        onClose={() => setScheduleWindow(undefined)} /></Suspense>
      : null}
  </div>;
}
