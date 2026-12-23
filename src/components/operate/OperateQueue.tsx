import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useVirtualList } from '../../hooks/useVirtualList';
import { getServiceRuntimeCapabilities } from '../../services';
import { getAllProjects, getProjectGroupByProjectId } from '../../services/globalProjects';
import { ALL_PROJECTS_FILTER, resolveAvailableProjectFilter, type TaskQueueStatusFilter } from '../../services/viewFilterPreferences';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import { cn } from '../../utils/cn';
import { TaskProjectFilter, type TaskProjectFilterOption } from '../tasks/TaskProjectFilter';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { SearchBar } from '../ui/SearchBar';
import { isSidebarTextInput, SidebarMenu, sidebarMenuPosition, type SidebarMenuPosition } from '../ui/SidebarMenu';

export interface OperateQueueRow {
  id: string;
  status: Exclude<TaskQueueStatusFilter, 'all'>;
  priority: number;
  deadline?: number | null;
  activityAt?: number;
  content: React.ReactNode;
}

interface OperateQueueProps {
  rows: OperateQueueRow[];
  activeFilters: { label: string; description?: string; remove: () => void }[];
  clearFilters: () => void;
  query: string;
  onQuery: (query: string) => void;
  filters: React.ReactNode;
  summary: React.ReactNode;
  empty: React.ReactNode;
  onProjectChange: () => void;
  projectCounts: ReadonlyMap<string, number>;
  /** Reports whether the rows shown, after every filter, include one that opens. */
  onSelectable: (selectable: boolean) => void;
}

const byUrgency = (a: OperateQueueRow, b: OperateQueueRow) => a.priority - b.priority ||
  (a.deadline ?? Infinity) - (b.deadline ?? Infinity) ||
  (b.activityAt ?? 0) - (a.activityAt ?? 0);
const rowKey = (row: OperateQueueRow) => row.id;

/** Search, filters and order of the Operate column. `OperateColumn` decides what a row is. */
export function OperateQueue({ rows, activeFilters: scopeFilters, clearFilters, query, onQuery, filters, summary, empty,
  onProjectChange, projectCounts, onSelectable }: OperateQueueProps) {
  const { t } = useTranslation();
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const filterPanelId = React.useId();
  const [isFilterPanelOpen, setIsFilterPanelOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(() => !!query);
  const [menuPosition, setMenuPosition] = useState<SidebarMenuPosition | null>(null);
  const { isAppLoading, appLoadError, standaloneProjects, projectGroups, openProjectNavigator } = useAppStore(useShallow(state => ({
    isAppLoading: state.isLoading,
    appLoadError: state.lastError,
    standaloneProjects: state.standaloneProjects ?? [],
    projectGroups: state.projectGroups,
    openProjectNavigator: state.openProjectNavigator,
  })));
  const { projectFilter, statusFilter, filtersHydrated, setProjectFilter, setStatusFilter, resetFilters } = useViewFilterStore(useShallow(state => ({
    projectFilter: state.implement.projectId,
    statusFilter: state.implement.status,
    filtersHydrated: state.isHydrated,
    setProjectFilter: state.setImplementProjectFilter,
    setStatusFilter: state.setImplementStatusFilter,
    resetFilters: state.resetImplementFilters,
  })));
  const launchDisabled = !getServiceRuntimeCapabilities().implementExecution;
  const launchLabel = launchDisabled
    ? t('implement.remoteExecutionUnavailable', 'Implementation actions are unavailable in remote mode.')
    : t('agsdl.launch.title', 'Launch a blueprint', { ns: 'agsdl' });
  const openLaunch = () => useArchitectLaunchStore.getState().open();

  const projects = useMemo(() => getAllProjects(projectGroups, standaloneProjects), [projectGroups, standaloneProjects]);
  const projectOptions = useMemo<TaskProjectFilterOption[]>(() => projects.map(project => ({
    id: project.id,
    name: project.name,
    path: project.path,
    groupName: getProjectGroupByProjectId(projectGroups, project.id)?.name ?? null,
    taskCount: projectCounts.get(project.id) ?? 0,
  })), [projects, projectGroups, projectCounts]);
  useEffect(() => {
    if (!filtersHydrated || isAppLoading || appLoadError) return;
    const available = resolveAvailableProjectFilter(projectFilter, projects.map(project => project.id));
    if (available !== projectFilter) setProjectFilter(available);
  }, [appLoadError, filtersHydrated, isAppLoading, projectFilter, projects, setProjectFilter]);

  const shown = useMemo(() => rows
    .filter(row => statusFilter === 'all' ? row.status !== 'snoozed' : row.status === statusFilter)
    .sort(byUrgency), [rows, statusFilter]);
  const selectable = shown.length > 0;
  useEffect(() => { onSelectable(selectable); }, [onSelectable, selectable]);

  const { parentRef, virtualItems, totalSize, measureElement } = useVirtualList({
    items: shown, getItemKey: rowKey, estimateSize: 54, overscan: 8, dynamicHeight: true, gap: 8,
  });
  // Keep short queues in normal document flow for keyboard navigation.
  const virtualized = shown.length > 60;
  const visibleRows = virtualized ? virtualItems : shown.map((item, index) => ({ index, item, start: 0, key: item.id }));

  const count = (status: OperateQueueRow['status']) => rows.filter(row => row.status === status).length;
  const lanes = [
    ['in_progress', t('implement.queueInProgress', 'In progress'), 'bg-sky-400'],
    ['completed', t('implement.queueCompleted', 'Completed'), 'bg-emerald-500'],
    ['snoozed', t('agsdl.inbox.snoozedTasks', 'Snoozed', { ns: 'agsdl' }), 'bg-muted-foreground'],
  ] as const;
  const activeFilters = [...scopeFilters];
  const project = projectOptions.find(item => item.id === projectFilter);
  if (project) activeFilters.unshift({ label: project.name, remove: () => setProjectFilter(ALL_PROJECTS_FILTER) });
  const lane = lanes.find(([status]) => status === statusFilter);
  if (lane) activeFilters.push({ label: lane[1], remove: () => setStatusFilter('all') });

  const resetFiltersButton = activeFilters.length > 0 && <button type="button"
    className="flex w-full items-center justify-center gap-1.5 rounded-md py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
    onClick={() => {
      clearFilters();
      resetFilters();
      filterTriggerRef.current?.focus();
    }}>
    <Icon name="funnel-x" size={14} />{t('agsdl.inbox.clearFilters', { ns: 'agsdl' })}
  </button>;
  const closeFiltersOnEscape = (event: React.KeyboardEvent) => {
    if (!isFilterPanelOpen || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    setIsFilterPanelOpen(false);
    filterTriggerRef.current?.focus();
  };

  return (
    <aside
      className="flex h-full w-full flex-col border-r border-border bg-card"
      data-tour-id="operate-executions"
      onContextMenu={event => {
        if (isSidebarTextInput(event.target)) return;
        event.preventDefault(); event.stopPropagation(); setMenuPosition(sidebarMenuPosition(event));
      }}
    >
      {menuPosition && <SidebarMenu position={menuPosition} onClose={() => setMenuPosition(null)} aria-label={t('implement.tasks', 'Tasks')} className="w-52">
        <button role="menuitem" type="button" disabled={launchDisabled}
          onClick={() => { setMenuPosition(null); openLaunch(); }}
          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent disabled:opacity-50">
          <Icon name="plus" size={12} />{launchLabel}
        </button>
        <button role="menuitem" type="button" onClick={() => { setMenuPosition(null); openProjectNavigator(); }}
          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent">
          <Icon name="settings" size={12} />{t('implement.manageProjects', 'Manage projects')}
        </button>
      </SidebarMenu>}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4"
        onKeyDown={event => {
          if (isSearchOpen && event.key === 'Escape') { onQuery(''); setIsSearchOpen(false); }
        }}>
        {isSearchOpen ? (
          <SearchBar
            value={query}
            onChange={onQuery}
            placeholder={t('implement.searchTasks', 'Search tasks...')}
            className="h-8 min-w-0 flex-1 rounded-md py-1 focus-within:border-border focus-within:ring-0"
            showClear={false}
            inputAutoFocus
            data-tour-id="implement-task-search"
          />
        ) : (
          <h1 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
            <Icon name="list-todo" size={16} className="text-primary" />
            {t('implement.tasks', 'Tasks')}
          </h1>
        )}
        <div className="flex shrink-0 items-center gap-1">
          <PanelHeaderIconButton
            icon={isSearchOpen ? 'x' : 'search'}
            label={isSearchOpen ? t('common.close', 'Close') : t('implement.searchTasks', 'Search tasks...')}
            pressed={isSearchOpen}
            className={isSearchOpen ? 'h-8 w-8' : undefined}
            onClick={() => {
              if (isSearchOpen) onQuery('');
              else setIsFilterPanelOpen(false);
              setIsSearchOpen(current => !current);
            }}
            data-tour-id="implement-search-toggle"
          />
          {!isSearchOpen && <>
            <PanelHeaderIconButton icon="plus" onClick={openLaunch} disabled={launchDisabled} label={launchLabel}
              data-tour-id="implement-launch-system" />
            <PanelHeaderIconButton
              ref={filterTriggerRef}
              icon="list-filter"
              label={t('implement.taskFilters', 'Task filters')}
              className={cn((isFilterPanelOpen || activeFilters.length > 0) && 'bg-accent text-foreground')}
              onClick={() => setIsFilterPanelOpen(open => !open)}
              onKeyDown={closeFiltersOnEscape}
              aria-expanded={isFilterPanelOpen}
              aria-controls={isFilterPanelOpen ? filterPanelId : undefined}
              data-tour-id="implement-task-filters"
            />
          </>}
        </div>
      </div>

      {isFilterPanelOpen && (
        <section
          id={filterPanelId}
          aria-label={t('implement.taskFilters', 'Task filters')}
          className="max-h-[65%] shrink-0 space-y-2 overflow-y-auto border-b border-border p-2"
          onKeyDown={closeFiltersOnEscape}
        >
          <div className="rounded-lg border border-border bg-background/50 p-0.5">
            <TaskProjectFilter
              projects={projectOptions}
              selectedProjectId={projectFilter === ALL_PROJECTS_FILTER ? null : projectFilter}
              totalTaskCount={[...projectCounts.values()].reduce((a, b) => a + b, 0)}
              onSelect={projectId => {
                onProjectChange();
                setProjectFilter(projectId || ALL_PROJECTS_FILTER);
              }}
            />
            {filters}
          </div>
          <div className="grid grid-cols-2 gap-1" aria-label={t('implement.taskStatusSummary', 'Task status summary')}>
            {lanes.map(([status, label, dotClassName]) => {
              const isActive = statusFilter === status;
              return (
                <button
                  key={status}
                  type="button"
                  onClick={() => setStatusFilter(isActive ? 'all' : status)}
                  aria-pressed={isActive}
                  title={label}
                  className={cn(
                    'flex min-h-7 min-w-0 items-center gap-1.5 rounded-md border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50',
                    isActive
                      ? 'border-primary/40 bg-primary/10 text-foreground'
                      : 'border-transparent text-foreground hover:bg-accent'
                  )}
                >
                  <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dotClassName)} />
                  <span className="min-w-0 flex-1 break-words text-xs leading-tight">{label}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{count(status)}</span>
                </button>
              );
            })}
          </div>
          {resetFiltersButton}
        </section>
      )}
      {!isFilterPanelOpen && activeFilters.length > 0 && <div className="flex max-h-[25%] shrink-0 flex-wrap gap-1 overflow-y-auto px-2 pb-1 pt-2">
        {activeFilters.map(({ label, description, remove }, index) => {
          const title = t('agsdl.inbox.removeFilter', { ns: 'agsdl', filter: description ?? label });
          return <button key={index} type="button" title={title} aria-label={title}
            onClick={() => { remove(); filterTriggerRef.current?.focus(); }}
            className="inline-flex min-h-6 max-w-full items-center gap-1.5 rounded-md bg-primary/10 px-2 text-[11px] font-medium text-foreground hover:bg-primary/20 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
            <span className="truncate">{label}</span><Icon name="x" size={12} className="shrink-0" />
          </button>;
        })}
      </div>}
      {summary}

      <div ref={parentRef} className="operate-scroll min-h-0 flex-1 overflow-y-auto">
        {shown.length === 0 ? <>
          {empty}
          {!isFilterPanelOpen && !query && resetFiltersButton}
        </> : <div className="p-2">
          <div className={virtualized ? 'relative' : 'space-y-2'} style={virtualized ? { height: totalSize } : undefined}>
            {visibleRows.map(row => (
              <div
                key={row.key}
                ref={virtualized ? measureElement : undefined}
                data-index={row.index}
                className={virtualized ? 'absolute left-0 top-0 w-full' : undefined}
                style={virtualized ? { transform: `translateY(${row.start}px)` } : undefined}
              >
                {row.item.content}
              </div>
            ))}
          </div>
        </div>}
      </div>
    </aside>
  );
}
