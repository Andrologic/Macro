import { lazy, Suspense, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getAllProjects } from '../../services/globalProjects';
import { getProjectCapabilities } from '../../services/projectCapabilities';
import { getFileChangesExecutionTargets } from '../../services/fileChangesReviewScope';
import { resolvePreparedTaskWorktreePath } from '../../services/preparedTaskWorktrees';
import { resolveProjectExecutionContext } from '../../services/projectExecutionContext';
import { directReviewFile, directReviewSnapshot, fsListDir, fsReadFileWithOptions, gitReviewFile, gitReviewSnapshot, gitWorktreeInspect, isTauriAvailable } from '../../services/tauriIpc';
import { useAppStore } from '../../stores/useAppStore';
import { useTaskStore, type ImplementTask } from '../../stores/useTaskStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import type { GitReviewChangeDto, GitReviewDiffHunkDto } from '../../types/generated/ipc';
import { cn } from '../../utils/cn';
import { CodeViewer } from '../ui/CodeViewer';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';

const TerminalPanel = lazy(() => import('../terminal/TerminalPanel'));
const BrowserPanel = lazy(() => import('./OperateBrowserPanel'));

type WorkspaceTab = 'changes' | 'files';
type PanelTab = WorkspaceTab | 'terminal' | 'browser';
type ReadResult<T> = { value: T; failed?: false } | { failed: true };

function useWorkspaceRead<T>(request: () => Promise<T>, revision: number) {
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

  return result?.request === request && result.revision === revision ? result.read : undefined;
}

function PanelMessage({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <p role={error ? 'alert' : 'status'} className="px-4 py-5 text-xs leading-relaxed text-muted-foreground">{children}</p>;
}

const entryClass = 'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary';

function WorkspaceFiles({ root, revision }: { root: string; revision: number }) {
  const { t } = useTranslation();
  const [directories, setDirectories] = useState([{ path: root, name: '' }]);
  const [selected, setSelected] = useState<{ path: string; name: string } | null>(null);
  const directory = directories[directories.length - 1];
  const list = useMemo(() => () => fsListDir({ path: directory.path, workspacePath: root, allowOutsideWorkspace: false }), [directory.path, root]);
  const entries = useWorkspaceRead(list, revision);
  const label = selected?.name ?? directories.slice(1).map(item => item.name).join(' / ');
  return <>
    {label && <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
      <PanelHeaderIconButton icon="arrow-left" label={t('implement.operatePanel.back')} onClick={() => {
        if (selected) setSelected(null);
        else setDirectories(current => current.slice(0, -1));
      }} />
      <span className="truncate text-xs font-medium" title={label}>{label}</span>
    </div>}
    {selected
      ? <WorkspaceFilePreview root={root} path={selected.path} revision={revision} />
      : !entries ? <PanelMessage>{t('common.loading')}</PanelMessage>
        : entries.failed ? <PanelMessage error>{t('implement.operatePanel.readFailed')}</PanelMessage>
          : entries.value.length === 0 ? <PanelMessage>{t('implement.operatePanel.emptyFolder')}</PanelMessage>
            : <ul className="p-2">
              {[...entries.value].sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name)).map(entry => (
                <li key={entry.path}>
                  <button type="button" className={entryClass} title={entry.name} onClick={() => {
                    if (entry.kind === 'directory') setDirectories(current => [...current, entry]);
                    else setSelected(entry);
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

function TaskDetails({ task, tab, revision }: { task: ImplementTask; tab: WorkspaceTab; revision: number }) {
  const { t } = useTranslation();
  const standaloneProjects = useAppStore(state => state.standaloneProjects);
  const projectGroups = useAppStore(state => state.projectGroups);
  const branchWorktrees = useTaskStore(state => state.branchWorktrees);
  const projects = useMemo(() => getAllProjects(projectGroups, standaloneProjects), [projectGroups, standaloneProjects]);
  const context = useMemo(() => resolveProjectExecutionContext({
    mode: 'Implement', projects, projectGroups, tasks: [task], selectedTaskId: task.id, branchWorktrees,
  }), [projects, projectGroups, task, branchWorktrees]);
  const [projectOverride, setProjectOverride] = useState<string | null>(null);
  const projectId = projectOverride && context.projectIds.includes(projectOverride) ? projectOverride : context.focusedProjectId;
  const project = projects.find(item => item.id === projectId);
  const cachedRoot = projectId ? context.workspacePathsByProjectId[projectId] : undefined;
  const target = useMemo(() => getFileChangesExecutionTargets(task).find(item => item.projectId === projectId), [task, projectId]);
  const resolveRoot = useMemo(() => () => cachedRoot || !target ? Promise.resolve(cachedRoot ?? null) : resolvePreparedTaskWorktreePath({
    target, branchWorktrees, getProjectById: () => project,
    tauri: { isTauriAvailable, gitWorktreeInspect: args => gitWorktreeInspect({ ...args, readOnly: true }) },
  }), [cachedRoot, target, branchWorktrees, project]);
  const workspace = useWorkspaceRead(resolveRoot, revision);
  const root = cachedRoot ?? (workspace && !workspace.failed ? workspace.value : null);
  const checkpointId = target?.checkpointId;
  const canReview = project && getProjectCapabilities(project).review && (project.gitSetupState === 'ready' || checkpointId);
  return <>
    <div className="min-w-0 border-b border-border px-3 py-2">
      <p className="truncate text-xs font-medium" title={task.title}>{task.title}</p>
      {context.projectIds.length > 1
        ? <select aria-label={t('implement.operatePanel.project')} value={projectId ?? ''} onChange={event => setProjectOverride(event.target.value)} className="mt-1 h-7 w-full min-w-0 rounded border border-border bg-background px-1 text-xs">
          {context.projectIds.map(id => <option key={id} value={id}>{projects.find(item => item.id === id)?.name ?? id}</option>)}
        </select>
        : project && <p className="mt-0.5 truncate text-xs text-muted-foreground">{project.name}</p>}
    </div>
    <div className="min-h-0 flex-1 overflow-auto">
      {!workspace && !root ? <PanelMessage>{t('common.loading')}</PanelMessage>
        : workspace?.failed ? <PanelMessage error>{t('implement.operatePanel.readFailed')}</PanelMessage>
        : !root ? <PanelMessage>{t('implement.operatePanel.noWorkspace')}</PanelMessage>
        : tab === 'files' ? <WorkspaceFiles key={root} root={root} revision={revision} />
          : canReview ? <WorkspaceChanges key={root} root={root} taskId={task.id} checkpointId={checkpointId} revision={revision} />
            : <PanelMessage>{t('implement.operatePanel.noDiffWorkspace')}</PanelMessage>}
    </div>
  </>;
}

export default function OperateDetailsPanel() {
  const { t } = useTranslation();
  const id = useId();
  const selectedTaskId = useAppStore(state => state.selectedTaskId);
  const close = useAppStore(state => state.setRightPanelOpen);
  const task = useTaskStore(state => state.tasks.find(item => item.id === selectedTaskId));
  const terminalOpen = useTerminalStore(state => state.panelOpen);
  const setTerminalOpen = useTerminalStore(state => state.setPanelOpen);
  const [selectedTab, setSelectedTab] = useState<PanelTab>('changes');
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('changes');
  const [browserOpened, setBrowserOpened] = useState(false);
  const [revision, setRevision] = useState(0);
  const tab = terminalOpen ? 'terminal' : selectedTab;
  const showWorkspace = tab === 'changes' || tab === 'files';
  const tabs = [
    { id: 'changes', icon: 'git-compare', label: t('implement.operatePanel.changes') },
    { id: 'files', icon: 'folder', label: t('implement.operatePanel.files') },
    { id: 'terminal', icon: 'terminal', label: t('terminal.title') },
    { id: 'browser', icon: 'globe', label: t('implement.operatePanel.browser') },
  ] as const;
  const selectTab = (next: PanelTab) => {
    setSelectedTab(next);
    if (next === 'changes' || next === 'files') setWorkspaceTab(next);
    if (next === 'browser') setBrowserOpened(true);
    setTerminalOpen(next === 'terminal');
  };
  const loading = <PanelMessage>{t('common.loading')}</PanelMessage>;

  return <aside aria-label={t('implement.operatePanel.label')} className="flex h-full min-h-0 min-w-0 flex-col border-l border-border bg-card">
    <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2">
      <div role="tablist" aria-label={t('implement.operatePanel.label')} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        {tabs.map(({ id: tabId, icon, label }, index) => <button key={tabId} id={`${id}-${tabId}`} type="button" role="tab"
          aria-selected={tab === tabId} aria-controls={`${id}-panel-${tabId}`} title={label} tabIndex={tab === tabId ? 0 : -1}
          onClick={() => selectTab(tabId)}
          onKeyDown={event => {
            const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
              : offset ? (index + offset + tabs.length) % tabs.length : null;
            if (next === null) return;
            event.preventDefault();
            selectTab(tabs[next].id);
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}
          className={cn('flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary',
            tab === tabId ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60')}>
          <Icon name={icon} size={14} className="shrink-0" />
          <span>{label}</span>
        </button>)}
      </div>
      <div className="flex shrink-0 gap-1">
        {showWorkspace && <PanelHeaderIconButton icon="refresh-cw" label={t('common.refresh')} disabled={!task} onClick={() => setRevision(current => current + 1)} />}
        <PanelHeaderIconButton icon="x" label={t('common.close')} onClick={() => { setTerminalOpen(false); close(false); }} />
      </div>
    </div>
    {tabs.map(({ id: panel }) => <div key={panel} role="tabpanel" id={`${id}-panel-${panel}`} aria-labelledby={`${id}-${panel}`}
      className={cn('min-h-0 flex-1', tab === panel ? 'flex flex-col' : 'hidden')}>
      {panel === workspaceTab && (task
        ? <TaskDetails key={task.id} task={task} tab={workspaceTab} revision={revision} />
        : <PanelMessage>{t('implement.operatePanel.selectTask')}</PanelMessage>)}
      {panel === 'terminal' && tab === panel && <Suspense fallback={loading}><TerminalPanel className="border-t-0" /></Suspense>}
      {panel === 'browser' && browserOpened && <Suspense fallback={loading}><BrowserPanel /></Suspense>}
    </div>)}
  </aside>;
}
