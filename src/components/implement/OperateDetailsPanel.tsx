import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useOperateSelection, type WorkflowRunTarget030 } from '../../services/operateWorkspace';
import { resolveRunTerminalTarget, runTerminalTaskId } from '../../services/runTerminal';
import { subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030 } from '../../services/workflowAgentTasks';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { getAllProjects } from '../../services/globalProjects';
import { getProjectCapabilities } from '../../services/projectCapabilities';
import { getFileChangesExecutionTargets } from '../../services/fileChangesReviewScope';
import { getWritableTaskTerminalProjects } from '../../services/manualTerminalTargets';
import { isManualDraftPendingInitialization } from '../../services/manualDraftInitialization';
import { resolvePreparedTaskWorktreePath } from '../../services/preparedTaskWorktrees';
import { resolveProjectExecutionContext } from '../../services/projectExecutionContext';
import { directReviewFile, directReviewSnapshot, fsListDir, fsReadFileWithOptions, fsStat, gitReviewFile, gitReviewSnapshot, gitWorktreeInspect, isTauriAvailable } from '../../services/tauriIpc';
import { useAppStore } from '../../stores/useAppStore';
import { useTaskStore, type ImplementTask } from '../../stores/useTaskStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { browserTab, EMPTY_OPERATE_TABS, useOperateTabsStore, type OperateSurface, type OperateSurfaceKind } from '../../stores/useOperateTabsStore';
import type { GitReviewChangeDto, GitReviewDiffHunkDto } from '../../types/generated/ipc';
import { cn } from '../../utils/cn';
import { CodeViewer } from '../ui/CodeViewer';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/Tabs';
import { SidebarMenu, type SidebarMenuPosition } from '../ui/SidebarMenu';
import { OperatePrivateAccessCards } from '../operate/OperatePrivateAccessCards';

const TerminalPanel = lazy(() => import('../terminal/TerminalPanel'));
const BrowserPanel = lazy(() => import('./OperateBrowserPanel'));
const OperateRunPanel = lazy(() => import('../operate/OperateRunPanel'));
const noSubscription = () => () => undefined;

type WorkspaceTab = 'changes' | 'files';
type ReadResult<T> = { value: T; failed?: false } | { failed: true };

function useWorkspaceRead<T>(request: () => Promise<T>, revision: number, keepPreviousRevision = false) {
  const [result, setResult] = useState<{ request: typeof request; revision: number; read: ReadResult<T> }>();
  useEffect(() => {
    let current = true;
    void request().then(value => {
      if (current) setResult({ request, revision, read: { value } });
    }).catch(() => {
      if (current) setResult({ request, revision, read: { failed: true } });
    });
    return () => { current = false; };
  }, [request, revision]);

  return result?.request === request && (keepPreviousRevision || result.revision === revision) ? result.read : undefined;
}

async function isWorkspaceDirectory(path: string, writable = false) {
  try {
    const stats = await fsStat(path, { workspacePath: path });
    return stats.kind === 'directory' && (!writable || !stats.is_readonly);
  } catch {
    return false;
  }
}
function PanelMessage({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <p role={error ? 'alert' : 'status'} className="px-4 py-5 text-xs leading-relaxed text-muted-foreground">{children}</p>;
}

const entryClass = 'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary';
const toolbarButtonClass = 'border-transparent bg-transparent hover:bg-accent focus-visible:ring-1 focus-visible:ring-primary';

type OpenWorkspaceFile = (file: { root: string; path: string; name: string }) => void;

function WorkspaceFiles({ root, revision, onOpenFile }: { root: string; revision: number; onOpenFile: OpenWorkspaceFile }) {
  const { t } = useTranslation();
  const [directories, setDirectories] = useState([{ path: root, name: '' }]);
  const directory = directories[directories.length - 1];
  const list = useMemo(() => () => fsListDir({ path: directory.path, workspacePath: root, allowOutsideWorkspace: false }), [directory.path, root]);
  const entries = useWorkspaceRead(list, revision);
  const label = directories.slice(1).map(item => item.name).join(' / ');
  return <>
    {label && <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
      <PanelHeaderIconButton icon="arrow-left" label={t('implement.operatePanel.back')} onClick={() => {
        setDirectories(current => current.slice(0, -1));
      }} />
      <span className="truncate text-xs font-medium" title={label}>{label}</span>
    </div>}
    {!entries ? <PanelMessage>{t('common.loading')}</PanelMessage>
        : entries.failed ? <PanelMessage error>{t('implement.operatePanel.readFailed')}</PanelMessage>
          : entries.value.length === 0 ? <PanelMessage>{t('implement.operatePanel.emptyFolder')}</PanelMessage>
            : <ul className="p-2">
              {[...entries.value].sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name)).map(entry => (
                <li key={entry.path}>
                  <button type="button" className={entryClass} title={entry.name} onClick={() => {
                    if (entry.kind === 'directory') setDirectories(current => [...current, entry]);
                    else onOpenFile({ root, path: entry.path, name: entry.name });
                  }}>
                    <Icon name={entry.kind === 'directory' ? 'folder' : 'file-code'} size={15} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    {entry.kind === 'directory' && <Icon name="chevron-right" size={13} className="shrink-0 text-muted-foreground" />}
                  </button>
                </li>
              ))}
            </ul>}
  </>;
}

function WorkspaceFilePreview({ root, path, revision }: { root: string; path: string; revision: number }) {
  const { t } = useTranslation();
  const read = useMemo(() => () => fsReadFileWithOptions({ path, workspacePath: root, allowOutsideWorkspace: false }), [root, path]);
  const file = useWorkspaceRead(read, revision);
  if (!file) return <PanelMessage>{t('common.loading')}</PanelMessage>;
  if (file.failed) return <PanelMessage error>{t('implement.operatePanel.readFailed')}</PanelMessage>;
  if (file.value.is_binary) return <PanelMessage>{t('implement.operatePanel.previewUnavailable')}</PanelMessage>;
  return <CodeViewer code={file.value.content} language={file.value.language ?? 'text'} className="h-full" />;
}

function UnifiedChanges({ hunks }: { hunks: GitReviewDiffHunkDto[] }) {
  const { t } = useTranslation();
  if (!hunks.length) return <PanelMessage>{t('implement.operatePanel.previewUnavailable')}</PanelMessage>;
  return <div className="overflow-x-auto font-mono text-[11px] leading-5">
    {hunks.map(hunk => <section key={hunk.header} className="min-w-max">
      <p className="bg-muted px-2 text-muted-foreground">{hunk.header}</p>
      {hunk.lines.map((line, index) => {
        const added = line.type === 'added';
        const removed = line.type === 'removed';
        return <div key={index} className={cn('flex whitespace-pre', added && 'bg-emerald-500/10', removed && 'bg-red-500/10')}>
          <span className="w-9 shrink-0 pr-2 text-right text-muted-foreground">{line.oldLineNumber}</span>
          <span className="w-9 shrink-0 pr-2 text-right text-muted-foreground">{line.newLineNumber}</span>
          <span className="w-4 shrink-0">{added ? '+' : removed ? '−' : ' '}</span>
          <code className="pr-3">{line.content}</code>
        </div>;
      })}
    </section>)}
  </div>;
}

function WorkspaceChanges({ root, revision, taskId, checkpointId }: { root: string; revision: number; taskId: string; checkpointId?: string }) {
  const { t } = useTranslation();
  const [path, setPath] = useState<string | null>(null);
  const load = useMemo(() => () => checkpointId
    ? directReviewSnapshot({ taskId, projectPath: root, checkpointId })
    : gitReviewSnapshot(root), [root, taskId, checkpointId]);
  const snapshot = useWorkspaceRead(load, revision);
  if (!snapshot) return <PanelMessage>{t('implement.loadingRepositoryChanges')}</PanelMessage>;
  if (snapshot.failed) return <PanelMessage error>{t('implement.operatePanel.readFailed')}</PanelMessage>;

  const selected = snapshot.value.changes.find(change => change.path === path);
  if (selected) return <>
    <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
      <PanelHeaderIconButton icon="arrow-left" label={t('implement.operatePanel.back')} onClick={() => setPath(null)} />
      <span className="min-w-0 flex-1 truncate text-xs font-medium" title={selected.path}>{selected.path}</span>
    </div>
    <ChangePreview change={selected} root={root} taskId={taskId} checkpointId={checkpointId} revision={revision} />
  </>;

  if (!snapshot.value.changes.length) return <PanelMessage>{t('implement.noDiff')}</PanelMessage>;
  return <ul className="p-2">
    {snapshot.value.changes.map(change => <li key={change.path}>
      <button type="button" className={entryClass} title={change.path} onClick={() => setPath(change.path)}>
        <Icon name="file-code" size={15} className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{change.path}</span>
        <span className="shrink-0 tabular-nums text-emerald-500">+{change.additions}</span>
        <span className="shrink-0 tabular-nums text-red-500">−{change.deletions}</span>
      </button>
    </li>)}
  </ul>;
}

function ChangePreview({ change, root, taskId, checkpointId, revision }: {
  change: GitReviewChangeDto; root: string; taskId: string; checkpointId?: string; revision: number;
}) {
  const { t } = useTranslation();
  const { path, status } = change;
  const load = useMemo(() => () => checkpointId
    ? directReviewFile({ taskId, projectPath: root, checkpointId, path, status })
    : gitReviewFile({ repoPath: root, path }), [root, taskId, checkpointId, path, status]);
  const file = useWorkspaceRead(load, revision);
  if (!file) return <PanelMessage>{t('implement.loadingFileDiff')}</PanelMessage>;
  if (file.failed) return <PanelMessage error>{t('implement.operatePanel.readFailed')}</PanelMessage>;
  return <UnifiedChanges hunks={file.value.isBinary || file.value.tooLarge ? [] : file.value.fullDiff.hunks} />;
}

type WorkspaceProject = {
  id: string;
  name: string;
  root: string;
  checkpointId?: string;
  canReview: boolean;
};

function useTaskWorkspaceProjects(task: ImplementTask | undefined, revision: number) {
  const standaloneProjects = useAppStore(state => state.standaloneProjects);
  const projectGroups = useAppStore(state => state.projectGroups);
  const branchWorktrees = useTaskStore(state => state.branchWorktrees);
  const workspacePathOverridesByProjectId = useTaskStore(state => state.activeWorkspacePathOverridesByProjectId);
  const read = useMemo(() => async () => {
    if (!task || !isTauriAvailable()) return [];
    const projects = getAllProjects(projectGroups, standaloneProjects);
    const context = resolveProjectExecutionContext({
      mode: 'Implement', projects, projectGroups, tasks: [task], selectedTaskId: task.id,
      branchWorktrees, workspacePathOverridesByProjectId,
    });
    const targets = getFileChangesExecutionTargets(task);
    const projectIds = context.focusedProjectId
      ? [context.focusedProjectId, ...context.projectIds.filter(id => id !== context.focusedProjectId)]
      : context.projectIds;
    const workspaces = await Promise.all(projectIds.map(async (id): Promise<WorkspaceProject | null> => {
      const project = projects.find(item => item.id === id);
      const target = targets.find(item => item.projectId === id);
      try {
        const root = context.workspacePathsByProjectId[id] ?? (target && await resolvePreparedTaskWorktreePath({
          target, branchWorktrees, getProjectById: () => project,
          tauri: { isTauriAvailable, gitWorktreeInspect: args => gitWorktreeInspect({ ...args, readOnly: true }) },
        }));
        if (!root || !(await isWorkspaceDirectory(root))) return null;
        const checkpointId = target?.checkpointId;
        return {
          id, root, name: project?.name ?? id, checkpointId,
          canReview: Boolean(project && getProjectCapabilities(project).review && (project.gitSetupState === 'ready' || checkpointId)),
        };
      } catch {
        return null;
      }
    }));
    return workspaces.filter(workspace => workspace !== null);
  }, [branchWorktrees, projectGroups, standaloneProjects, task, workspacePathOverridesByProjectId]);
  return useWorkspaceRead(read, revision, true);
}

function TaskDetails({ taskId, projects, tab, revision, onOpenFile }: {
  taskId: string; projects: WorkspaceProject[]; tab: WorkspaceTab; revision: number; onOpenFile: OpenWorkspaceFile;
}) {
  const { t } = useTranslation();
  const [projectOverride, setProjectOverride] = useState<string | null>(null);
  const project = projects.find(item => item.id === projectOverride) ?? projects[0];
  if (!project) return <PanelMessage>{t(tab === 'files' ? 'implement.operatePanel.noWorkspace' : 'implement.operatePanel.noDiffWorkspace')}</PanelMessage>;
  const { root, checkpointId } = project;
  return <>
    {projects.length > 1 && <div className="min-w-0 border-b border-border px-3 py-2">
      <select aria-label={t('implement.operatePanel.project')} value={project.id} onChange={event => setProjectOverride(event.target.value)} className="h-7 w-full min-w-0 rounded-md border border-border bg-background px-2 text-xs">
        {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </div>}
    <div className="min-h-0 flex-1 overflow-auto">
      {tab === 'files' ? <WorkspaceFiles key={root} root={root} revision={revision} onOpenFile={onOpenFile} />
        : <WorkspaceChanges key={root} root={root} taskId={taskId} checkpointId={checkpointId} revision={revision} />}
    </div>
  </>;
}

function BrowserTabName({ tab }: { tab: Extract<OperateSurface, { kind: 'browser' }> }) {
  const { t } = useTranslation();
  const { phase, title, location, target, detached } = useStore(tab.session.state);
  const host = target || location ? new URL(target || location).host : t('implement.operatePanel.browser');
  const label = title && !target ? title + ' · ' + host : host;
  return <>
    <Icon name={phase === 'loading' ? 'loader' : phase === 'suspended' ? 'pause' : detached ? 'arrow-up-right' : 'globe'} size={14}
      className={cn('shrink-0', phase === 'loading' && 'animate-spin')} />
    <bdi title={label} className="truncate">{label}</bdi>
  </>;
}

export default function OperateDetailsPanel() {
  const selection = useOperateSelection();
  if (selection.kind === 'agents') return selection.target
    ? <RunDetails target={selection.target} /> : null;
  return <ClassicTaskDetails />;
}

function RunDetails({ target }: { target: WorkflowRunTarget030 }) {
  const { t } = useTranslation();
  const registrations = useSyncExternalStore(subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030, workflowRunAccessSnapshot030);
  const run = resolveRunTerminalTarget(target, registrations);
  const runKey = runTerminalTaskId(target.scope.systemStartId);
  const selected = useOperateTabsStore(state => state.byTask.get(runKey)?.activeId === 'terminal');
  const terminalOpen = selected && !!run;
  const setTerminalOpen = useTerminalStore(state => state.setPanelOpen);
  useEffect(() => {
    if (!terminalOpen) return;
    setTerminalOpen(true);
    return () => setTerminalOpen(false);
  }, [runKey, setTerminalOpen, terminalOpen]);
  const select = (value: string) => {
    const store = useOperateTabsStore.getState();
    if (value === 'terminal') store.open(runKey, { id: 'terminal', kind: 'terminal' });
    else store.close(runKey, 'terminal');
  };
  const tabClass = (active: boolean) => cn('inline-flex h-full items-center gap-2 rounded-none border-b-2 px-2.5 py-0 text-xs shadow-none disabled:cursor-not-allowed disabled:opacity-50',
    active ? 'border-primary bg-transparent text-foreground' : 'border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground');

  return <Tabs defaultValue="run" value={terminalOpen ? 'terminal' : 'run'} onValueChange={select}
    className="flex h-full min-h-0 min-w-0 flex-col border-l border-border bg-card">
    <TabsList aria-label={t('implement.operatePanel.runViews')}
      className="flex h-12 shrink-0 items-stretch gap-1 rounded-none border-0 border-b border-border bg-muted/25 px-2 py-0">
      <TabsTrigger value="run" data-operate-run-view="run" className={tabClass(!terminalOpen)}>
        <Icon name="workflow" size={14} className={cn('shrink-0', !terminalOpen && 'text-primary')} />{t('implement.operatePanel.run')}
      </TabsTrigger>
      <TabsTrigger value="terminal" data-operate-run-view="terminal" disabled={!run} className={tabClass(terminalOpen)}
        title={run ? undefined : t('implement.operatePanel.runTerminalUnavailable')}>
        <Icon name="terminal" size={14} className={cn('shrink-0', terminalOpen && 'text-primary')} />{t('terminal.title')}
      </TabsTrigger>
    </TabsList>
    <TabsContent value="run" className="mt-0 min-h-0 flex-1 animate-none">
      <Suspense fallback={null}><OperateRunPanel target={target} details /></Suspense>
    </TabsContent>
    {run && <TabsContent value="terminal" className="mt-0 min-h-0 flex-1 animate-none">
      <Suspense fallback={<PanelMessage>{t('common.loading')}</PanelMessage>}>
        <TerminalPanel key={runKey} run={run} className="border-t-0" />
      </Suspense>
    </TabsContent>}
  </Tabs>;
}

function ClassicTaskDetails() {
  const taskId = useAppStore(state => state.selectedTaskId);
  return taskId ? <TaskWorkspacePanel key={taskId} taskId={taskId} /> : null;
}

function TaskWorkspacePanel({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const id = useId();
  const closePanel = useAppStore(state => state.setRightPanelOpen);
  const task = useTaskStore(state => state.tasks.find(item => item.id === taskId));
  const { tabs, activeId } = useOperateTabsStore(state => state.byTask.get(taskId) ?? EMPTY_OPERATE_TABS);
  const setTerminalOpen = useTerminalStore(state => state.setPanelOpen);
  const [revision, setRevision] = useState(0);
  const workspaceRead = useTaskWorkspaceProjects(task, revision);
  const workspaceProjects = workspaceRead && !workspaceRead.failed ? workspaceRead.value : [];
  const reviewProjects = workspaceProjects.filter(project => project.canReview);
  const terminalSelection = useAppStore(useShallow(state => ({
    standaloneProjects: state.standaloneProjects,
    projectGroups: state.projectGroups,
    selectedGroupId: state.selectedGroupId,
    selectedProjectId: state.selectedProjectId,
  })));
  const checkTerminal = useMemo(() => async () => {
    if (!isTauriAvailable()) return false;
    const projects = getWritableTaskTerminalProjects({ ...terminalSelection, selectedTask: task });
    const available = await Promise.all(projects.map(project => isWorkspaceDirectory(project.path, true)));
    return available.some(Boolean);
  }, [terminalSelection, task]);
  const terminalRead = useWorkspaceRead(checkTerminal, revision, true);
  const canOpenTerminal = Boolean(terminalRead && !terminalRead.failed && terminalRead.value);
  const terminalUnavailable = !terminalRead ? t('common.loading') : isManualDraftPendingInitialization(task)
    ? t('terminal.manualDraftBlockedDescription') : t('terminal.noTerminalForSubProject');
  const workspaceUnavailable = (key: 'noWorkspace' | 'noDiffWorkspace') =>
    workspaceRead ? t(`implement.operatePanel.${key}`) : t('common.loading');
  const unavailable = {
    browser: undefined,
    terminal: canOpenTerminal ? undefined : terminalUnavailable,
    changes: reviewProjects.length ? undefined : workspaceUnavailable('noDiffWorkspace'),
    files: workspaceProjects.length ? undefined : workspaceUnavailable('noWorkspace'),
  };
  const [menuPosition, setMenuPosition] = useState<SidebarMenuPosition | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const options = {
    browser: { icon: 'globe', label: t('implement.operatePanel.browser') },
    terminal: { icon: 'terminal', label: t('terminal.title') },
    changes: { icon: 'git-compare', label: t('implement.operatePanel.changes') },
    files: { icon: 'folder', label: t('implement.operatePanel.files') },
  } as const;
  const views = Object.entries(options) as Array<[OperateSurfaceKind, typeof options[OperateSurfaceKind]]>;
  const active = tabs.find(tab => tab.id === activeId);
  const browser = active?.kind === 'browser' ? active.session.state : null;
  const detached = useSyncExternalStore(browser?.subscribe ?? noSubscription, () => browser?.getState().detached);
  const [expandedTab, setExpandedTab] = useState<string | null>(null);
  const expanded = active?.kind === 'browser' && !detached && expandedTab === activeId;
  const loading = <PanelMessage>{t('common.loading')}</PanelMessage>;
  const focusTab = (next: string) => requestAnimationFrame(() => document.getElementById(`${id}-${next}`)?.focus());
  const open = (surface: OperateSurface) => {
    useOperateTabsStore.getState().open(taskId, surface);
    setTerminalOpen(surface.kind === 'terminal');
    setMenuPosition(null);
    focusTab(surface.id);
  };
  const openKind = (kind: OperateSurfaceKind) => {
    if (unavailable[kind]) return;
    if (kind === 'browser') open(browserTab());
    else open({ id: kind, kind });
  };
  const activate = (tab: OperateSurface) => {
    useOperateTabsStore.getState().activate(taskId, tab.id);
    setTerminalOpen(tab.kind === 'terminal' && canOpenTerminal);
  };
  const closeTab = (tabId: string) => {
    const store = useOperateTabsStore.getState();
    store.close(taskId, tabId);
    const group = useOperateTabsStore.getState().byTask.get(taskId);
    setTerminalOpen(canOpenTerminal && group?.tabs.find(tab => tab.id === group.activeId)?.kind === 'terminal');
    if (group?.activeId) focusTab(group.activeId);
    else {
      closePanel(false);
      document.querySelector<HTMLButtonElement>('[data-tour-id="toggle-right-panel"]')?.focus();
    }
  };
  const openFile: OpenWorkspaceFile = file => open({ ...file, id: `file-${encodeURIComponent(JSON.stringify([file.root, file.path]))}`, kind: 'file' });

  return <aside aria-label={t('implement.operatePanel.label')}
    className={cn('flex h-full min-h-0 min-w-0 flex-col border-l border-border bg-card', expanded && 'absolute inset-0 z-20')}
    onKeyDown={event => {
      if (expanded && event.key === 'Escape' && !event.defaultPrevented) setExpandedTab(null);
    }}>
    <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border bg-muted/25 px-2">
      {tabs.length === 0 && <div className="flex min-w-0 items-center gap-2 px-2 text-sm font-medium">
        <Icon name="layers" size={15} className="shrink-0 text-primary" />
        <span className="truncate">{t('implement.operatePanel.label')}</span>
      </div>}
      {tabs.length > 0 && <div role="tablist" aria-label={t('implement.operatePanel.label')} className="flex h-full min-w-0 items-stretch overflow-x-auto px-px [scrollbar-width:none]">
        {tabs.map((tab, index) => {
          const selected = tab.id === activeId;
          const label = tab.kind === 'file' ? tab.name : options[tab.kind].label;
          const icon = tab.kind === 'file' ? 'file-code' : options[tab.kind].icon;
          return <div key={tab.id} role="presentation" className={cn('group relative flex max-w-full shrink-0 items-center border-b-2 pr-1',
            selected ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground')}>
            <button id={`${id}-${tab.id}`} type="button" role="tab" data-operate-surface={tab.kind}
              aria-selected={selected} aria-controls={`${id}-panel-${tab.id}`} title={label} tabIndex={selected ? 0 : -1}
              onClick={() => activate(tab)}
              onAuxClick={event => {
                if (event.button === 1) closeTab(tab.id);
              }}
              onKeyDown={event => {
                if (event.key === 'Delete') {
                  event.preventDefault();
                  closeTab(tab.id);
                  return;
                }
                const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                  : offset ? (index + offset + tabs.length) % tabs.length : null;
                if (next === null) return;
                event.preventDefault();
                activate(tabs[next]);
                focusTab(tabs[next].id);
              }}
              className="flex max-w-36 min-w-0 items-center gap-2 rounded-md py-2 pl-2.5 pr-1.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary">
              {tab.kind === 'browser' ? <BrowserTabName tab={tab} /> : <>
                <Icon name={icon} size={14} className={cn('shrink-0', selected && 'text-primary')} />
                <span className="truncate">{label}</span>
              </>}
            </button>
            <button type="button" tabIndex={selected ? 0 : -1} aria-label={t('implement.operatePanel.closeTab', { name: label })}
              aria-describedby={`${id}-${tab.id}`} onClick={() => closeTab(tab.id)}
              className={cn('grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary',
                !selected && '[@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')}>
              <Icon name="x" size={12} />
            </button>
          </div>;
        })}
      </div>}
      {tabs.length > 0 && <PanelHeaderIconButton ref={addButton} icon="plus" label={t('implement.operatePanel.addTab')} aria-expanded={Boolean(menuPosition)}
        aria-haspopup="menu" className={toolbarButtonClass} onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          setMenuPosition(position => position ? null : { left: rect.left, top: rect.bottom + 5 });
        }} />}
      {(active?.kind === 'changes' || active?.kind === 'files' || active?.kind === 'file') &&
        <PanelHeaderIconButton icon="refresh-cw" label={t('common.refresh')} className={cn(toolbarButtonClass, 'ml-auto')} disabled={!task} onClick={() => setRevision(value => value + 1)} />}
      {active?.kind === 'browser' && !detached && <PanelHeaderIconButton icon={expanded ? 'minimize' : 'expand'}
        label={t(expanded ? 'implement.operatePanel.restore' : 'implement.operatePanel.expand')}
        className={cn(toolbarButtonClass, 'ml-auto')} pressed={expanded} onClick={() => setExpandedTab(expanded ? null : activeId)} />}
    </div>
    {task?.workflow_execution && <OperatePrivateAccessCards scope={task.workflow_execution}
      activationIds={new Set(task.workflow_execution.activationIds)} />}
    {!active && <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="grid min-h-full place-items-center px-5 py-5">
        <div className="w-full max-w-64">
          <div className="divide-y divide-border rounded-xl border border-border bg-muted/20 p-1">
            {views.map(([kind, { icon, label }]) =>
              <div key={kind} className="py-0.5 first:pt-0 last:pb-0">
                <button type="button" data-operate-launcher={kind} disabled={Boolean(unavailable[kind])} onClick={() => openKind(kind)}
                  title={unavailable[kind]}
                  className={cn(entryClass, 'group h-10 gap-3 rounded-[11px] py-0 pl-1.5 pr-2 text-sm font-medium transition-colors disabled:text-muted-foreground disabled:hover:bg-transparent')}>
                  <span className="grid size-7 shrink-0 place-items-center rounded-[5px] bg-accent/70 text-muted-foreground group-enabled:group-hover:text-primary">
                    <Icon name={icon} size={15} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <Icon name="chevron-right" size={13} className="shrink-0 text-muted-foreground group-disabled:invisible" />
                </button>
              </div>)}
          </div>
        </div>
      </div>
    </div>}
    {menuPosition && tabs.length > 0 && <SidebarMenu position={menuPosition} triggerRef={addButton} onClose={() => setMenuPosition(null)}
      aria-label={t('implement.operatePanel.addTab')} className="w-44">
      {views.map(([kind, { icon, label }]) =>
        <button key={kind} type="button" role="menuitem" data-operate-surface={kind} disabled={Boolean(unavailable[kind])}
          title={unavailable[kind]}
          className={cn(entryClass, 'disabled:text-muted-foreground disabled:hover:bg-transparent')} onClick={() => openKind(kind)}>
          <Icon name={icon} size={14} className="shrink-0 text-muted-foreground" />{label}
        </button>)}
    </SidebarMenu>}
    {tabs.map(tab => <div key={`${taskId}:${tab.id}`} role="tabpanel" id={`${id}-panel-${tab.id}`} aria-labelledby={`${id}-${tab.id}`}
      className={cn('min-h-0 flex-1', tab.id === activeId ? 'flex flex-col' : 'hidden')}>
      {(tab.kind === 'files' || tab.kind === 'changes') && (workspaceRead
        ? <TaskDetails taskId={taskId} projects={tab.kind === 'files' ? workspaceProjects : reviewProjects}
            tab={tab.kind} revision={revision} onOpenFile={openFile} />
        : loading)}
      {tab.kind === 'file' && <div className="min-h-0 flex-1 overflow-auto">
        <WorkspaceFilePreview root={tab.root} path={tab.path} revision={revision} />
      </div>}
      {tab.kind === 'terminal' && tab.id === activeId && (canOpenTerminal
        ? <Suspense fallback={loading}><TerminalPanel className="border-t-0" onPreview={url => open(browserTab(url))} /></Suspense>
        : <PanelMessage>{terminalUnavailable}</PanelMessage>)}
      {tab.kind === 'browser' && <Suspense fallback={loading}>
        <BrowserPanel task={taskId} taskTitle={task?.title || taskId} session={tab.session} active={tab.id === activeId}
          onNewTab={(url, profile) => open(browserTab(url, profile))} />
      </Suspense>}
    </div>)}
  </aside>;
}
