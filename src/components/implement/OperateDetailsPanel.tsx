import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { useOperateSelection, type WorkflowRunTarget030 } from '../../services/operateWorkspace';
import { resolveRunTerminalTarget, RUN_FOLDER_UNAVAILABLE, runTerminalTaskId } from '../../services/runTerminal';
import { subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030 } from '../../services/workflowRunAccess';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { architectLaunch } from '../../services/ipc/architectLaunch';
import type { FsDirEntryDto, FsFileContentDto } from '../../services/ipc/filesystem.types';
import { isVisibleTerminalTab, useTerminalStore, type TerminalTab } from '../../stores/useTerminalStore';
import { browserTab, EMPTY_OPERATE_TABS, useOperateTabsStore, type OperateSurface, type OperateSurfaceKind } from '../../stores/useOperateTabsStore';
import type { IconName } from '../../types/icon';
import { cn } from '../../utils/cn';
import { CodeViewer } from '../ui/CodeViewer';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { notify } from '../ui/toastService';
import { SidebarMenu, type SidebarMenuPosition } from '../ui/SidebarMenu';

const TerminalPanel = lazy(() => import('../terminal/TerminalPanel'));
const BrowserPanel = lazy(() => import('./OperateBrowserPanel'));
const OperateRunPanel = lazy(() => import('../operate/OperateRunPanel'));
const MarkdownRenderer = lazy(() => import('../chat/MarkdownRenderer').then(module => ({ default: module.MarkdownRenderer })));
const noSubscription = () => () => undefined;

type ReadResult<T> = { value: T; failed?: false } | { failed: true; error: string };

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? error);

function useWorkspaceRead<T>(request: () => Promise<T>, revision: number, keepPreviousRevision = false) {
  const [result, setResult] = useState<{ request: typeof request; revision: number; read: ReadResult<T> }>();
  useEffect(() => {
    let current = true;
    void request().then(value => {
      if (current) setResult({ request, revision, read: { value } });
    }).catch(error => {
      if (current) setResult({ request, revision, read: { failed: true, error: errorMessage(error) } });
    });
    return () => { current = false; };
  }, [request, revision]);

  return result?.request === request && (keepPreviousRevision || result.revision === revision) ? result.read : undefined;
}

function PanelMessage({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <p role={error ? 'alert' : 'status'} className="px-4 py-5 text-xs leading-relaxed text-muted-foreground">{children}</p>;
}

function ReadFailure({ error }: { error: string }) {
  const { t } = useTranslation();
  return <PanelMessage error>{t(error.includes(RUN_FOLDER_UNAVAILABLE) ? 'terminal.runFolderUnavailable' : 'implement.operatePanel.readFailed')}</PanelMessage>;
}

const entryClass = 'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary';
const toolbarButtonClass = 'border-transparent bg-transparent hover:bg-accent focus-visible:ring-1 focus-visible:ring-primary';

type WorkspaceEntry = { name: string; path: string };
/** Files are named by their path in the run folder; only the backend knows where that is. */
interface FileSource {
  list: (path: string) => Promise<FsDirEntryDto[]>;
  read: (path: string) => Promise<FsFileContentDto>;
  openFolder: () => void;
}

function OpenFolderButton({ source }: { source: FileSource }) {
  const { t } = useTranslation();
  return <PanelHeaderIconButton icon="folder-open" label={t('agsdl.launch.openFolder', { ns: 'agsdl' })}
    className={cn(toolbarButtonClass, 'ml-auto')} onClick={source.openFolder} />;
}

function WorkspaceFiles({ source, revision, onOpenFile }: { source: FileSource; revision: number; onOpenFile: (file: WorkspaceEntry) => void }) {
  const { t } = useTranslation();
  const [directories, setDirectories] = useState([{ path: '', name: '' }]);
  const directory = directories[directories.length - 1];
  const list = useMemo(() => () => source.list(directory.path), [directory.path, source]);
  const entries = useWorkspaceRead(list, revision, true);
  const label = directories.slice(1).map(item => item.name).join(' / ');
  return <>
    <div className="flex min-h-9 items-center gap-2 border-b border-border px-2 py-1">
      {label && <PanelHeaderIconButton icon="arrow-left" label={t('implement.operatePanel.back')} onClick={() => {
        setDirectories(current => current.slice(0, -1));
      }} />}
      <span className="min-w-0 truncate px-1 text-xs font-medium" title={label}>{label || t('implement.operatePanel.runFolder')}</span>
      <OpenFolderButton source={source} />
    </div>
    {!entries ? <PanelMessage>{t('common.loading')}</PanelMessage>
        : entries.failed ? <ReadFailure error={entries.error} />
          : entries.value.length === 0 ? <PanelMessage>{t('implement.operatePanel.emptyFolder')}</PanelMessage>
            : <ul className="p-2">
              {[...entries.value].sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name)).map(entry => (
                <li key={entry.path}>
                  <button type="button" className={entryClass} title={entry.name} onClick={() => {
                    if (entry.kind === 'directory') setDirectories(current => [...current, entry]);
                    else onOpenFile({ path: entry.path, name: entry.name });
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

function WorkspaceFilePreview({ source, path, revision }: { source: FileSource; path: string; revision: number }) {
  const { t } = useTranslation();
  const read = useMemo(() => () => source.read(path), [source, path]);
  const file = useWorkspaceRead(read, revision, true);
  if (!file) return <PanelMessage>{t('common.loading')}</PanelMessage>;
  if (file.failed) return <ReadFailure error={file.error} />;
  if (file.value.is_binary) return <div className="flex items-center pr-2">
    <PanelMessage>{t('implement.operatePanel.previewUnavailable')}</PanelMessage>
    <OpenFolderButton source={source} />
  </div>;
  if (/\.(md|markdown)$/i.test(path)) return <Suspense fallback={<PanelMessage>{t('common.loading')}</PanelMessage>}>
    <MarkdownRenderer content={file.value.content} className="p-4" />
  </Suspense>;
  return <CodeViewer code={file.value.content} language={file.value.language ?? 'text'} className="h-full" />;
}

const fileSurface = (file: WorkspaceEntry): OperateSurface => ({ ...file, id: `file-${encodeURIComponent(file.path)}`, kind: 'file' });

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

type PanelTab = { surface: OperateSurface; label: string; title: string; terminal?: TerminalTab };

/** Terminals live in their own store. Those restored from an earlier session join the end of the strip. */
function panelSurfaces(stored: OperateSurface[], terminals: TerminalTab[]): OperateSurface[] {
  return [
    ...stored.filter(surface => surface.kind !== 'terminal' || terminals.some(tab => tab.id === surface.id)),
    ...terminals.filter(tab => !stored.some(surface => surface.id === tab.id)).map(tab => ({ id: tab.id, kind: 'terminal' as const })),
  ];
}
const ownedTerminals = (state: { tabs: Record<string, TerminalTab>; tabOrder: string[] }, owner: string) =>
  state.tabOrder.map(id => state.tabs[id]).filter(tab => tab?.taskId === owner && isVisibleTerminalTab(tab));

function usePanelTabs(owner: string): { tabs: PanelTab[]; activeId: string | null } {
  const { t } = useTranslation();
  const { tabs: stored, activeId } = useOperateTabsStore(state => state.byTask.get(owner) ?? EMPTY_OPERATE_TABS);
  const terminals = useTerminalStore(useShallow(state => ownedTerminals(state, owner)));
  return useMemo(() => {
    const byId = new Map(terminals.map(tab => [tab.id, tab]));
    const severalProjects = new Set(terminals.map(tab => tab.projectId)).size > 1;
    const counts = new Map<string, number>();
    const tabs = panelSurfaces(stored, terminals).map((surface): PanelTab => {
      if (surface.kind === 'file') return { surface, label: surface.name, title: surface.name };
      if (surface.kind !== 'terminal') {
        const label = t(`implement.operatePanel.${surface.kind}`);
        return { surface, label, title: label };
      }
      const terminal = byId.get(surface.id)!;
      if (terminal.kind === 'task') return { surface, terminal, label: terminal.title, title: terminal.title };
      const name = severalProjects ? `${t('terminal.title')} · ${terminal.projectName}` : t('terminal.title');
      const count = (counts.get(name) ?? 0) + 1;
      counts.set(name, count);
      return { surface, terminal, label: count > 1 ? `${name} ${count}` : name, title: terminal.title };
    });
    return { tabs, activeId: tabs.some(tab => tab.surface.id === activeId) ? activeId : null };
  }, [activeId, stored, t, terminals]);
}

interface PanelAction {
  id: string;
  kind: OperateSurfaceKind;
  icon: IconName;
  label: string;
  unavailable?: string;
  create: () => OperateSurface | Promise<OperateSurface>;
}

const surfaceIcons = { terminal: 'terminal', files: 'folder', file: 'file-code' } as const;

/** One flat strip: every terminal, page and file is a direct tab. */
function WorkspacePanel({ owner, label, home, actions, notice, onRefresh, onEmpty, renderSurface }: {
  owner: string;
  label: string;
  /** Permanent first tab. Without it, an empty panel offers its actions. */
  home?: { icon: IconName; label: string; content: ReactNode };
  actions: PanelAction[];
  notice?: ReactNode;
  onRefresh?: () => void;
  onEmpty?: () => void;
  renderSurface?: (surface: OperateSurface, open: (surface: OperateSurface) => void) => ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const { tabs, activeId } = usePanelTabs(owner);
  const [menuPosition, setMenuPosition] = useState<SidebarMenuPosition | null>(null);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const active = tabs.find(tab => tab.surface.id === activeId)?.surface;
  const browser = active?.kind === 'browser' ? active.session.state : null;
  const detached = useSyncExternalStore(browser?.subscribe ?? noSubscription, () => browser?.getState().detached);
  const [expandedTab, setExpandedTab] = useState<string | null>(null);
  const expanded = active?.kind === 'browser' && !detached && expandedTab === activeId;
  const loading = <PanelMessage>{t('common.loading')}</PanelMessage>;

  const terminalId = active?.kind === 'terminal' ? active.id : null;
  useEffect(() => {
    if (!terminalId) return;
    useTerminalStore.getState().activateTab(terminalId);
    useTerminalStore.getState().setPanelOpen(true);
    return () => useTerminalStore.getState().setPanelOpen(false);
  }, [terminalId]);

  const HOME = 'home';
  // The strip scrolls when it overflows: the tab in use must stay visible.
  useEffect(() => {
    document.getElementById(`${id}-${activeId ?? HOME}`)?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeId, id, tabs.length, toolbar]);
  const focusTab = (next: string) => requestAnimationFrame(() => document.getElementById(`${id}-${next}`)?.focus());
  const open = (surface: OperateSurface) => {
    // Opening can follow an asynchronous creation, so read the strip as it is now.
    const store = useOperateTabsStore.getState();
    store.open(owner, surface, panelSurfaces(store.byTask.get(owner)?.tabs ?? [], ownedTerminals(useTerminalStore.getState(), owner)));
    // A new terminal takes the keyboard itself.
    if (surface.kind !== 'terminal') focusTab(surface.id);
  };
  const run = (action: PanelAction) => {
    setMenuPosition(null);
    if (action.unavailable) return;
    void Promise.resolve().then(action.create).then(open).catch(error => {
      const message = errorMessage(error);
      notify.error(message.includes(RUN_FOLDER_UNAVAILABLE) ? t('terminal.runFolderUnavailable') : message);
    });
  };
  const activate = (next: string | null) => useOperateTabsStore.getState().activate(owner, next);
  const closeTab = (surface: OperateSurface) => {
    useOperateTabsStore.getState().close(owner, surface.id, previous => {
      const strip = panelSurfaces(previous.tabs, ownedTerminals(useTerminalStore.getState(), owner));
      const index = strip.findIndex(tab => tab.id === surface.id);
      const next = previous.activeId === surface.id ? (strip[index + 1] ?? strip[index - 1])?.id ?? null : previous.activeId;
      activate(next);
      if (surface.kind === 'terminal') {
        void useTerminalStore.getState().closeTab(surface.id).catch(error =>
          notify.error(error instanceof Error ? error.message : t('common.error')));
      }
      if (next || home) focusTab(next ?? HOME);
      else if (strip.length === 1) onEmpty?.();
    });
  };
  const strip = [...(home ? [null] : []), ...tabs.map(tab => tab.surface.id)];
  const moveFocus = (event: KeyboardEvent, current: string | null) => {
    const index = strip.indexOf(current);
    const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? strip.length - 1
      : offset ? (index + offset + strip.length) % strip.length : null;
    if (next === null) return;
    event.preventDefault();
    activate(strip[next]);
    focusTab(strip[next] ?? HOME);
  };
  const frameClass = (selected: boolean) => cn('group relative flex max-w-full shrink-0 items-center border-b-2',
    selected ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground');
  const tabClass = 'flex max-w-40 min-w-0 items-center gap-2 rounded-md py-2 pl-2.5 pr-1.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary';
  const hasStrip = Boolean(home) || tabs.length > 0;

  return <aside aria-label={label}
    className={cn('flex h-full min-h-0 min-w-0 flex-col border-l border-border bg-card', expanded && 'absolute inset-0 z-20')}
    onKeyDown={event => {
      if (expanded && event.key === 'Escape' && !event.defaultPrevented) setExpandedTab(null);
    }}>
    <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border bg-muted/25 px-2">
      {!hasStrip && <div className="flex min-w-0 items-center gap-2 px-2 text-sm font-medium">
        <Icon name="layers" size={15} className="shrink-0 text-primary" />
        <span className="truncate">{label}</span>
      </div>}
      {hasStrip && <div role="tablist" aria-label={label} className="flex h-full min-w-0 items-stretch overflow-x-auto px-px [scrollbar-width:none]">
        {home && <div role="presentation" className={cn(frameClass(!active), 'pr-1')}>
          <button id={`${id}-${HOME}`} type="button" role="tab" data-operate-surface={HOME} aria-selected={!active}
            aria-controls={`${id}-panel-${HOME}`} tabIndex={active ? -1 : 0} className={tabClass}
            onClick={() => activate(null)} onKeyDown={event => moveFocus(event, null)}>
            <Icon name={home.icon} size={14} className={cn('shrink-0', !active && 'text-primary')} />{home.label}
          </button>
        </div>}
        {tabs.map(({ surface, label: name, title, terminal }) => {
          const selected = surface.id === activeId;
          const status = terminal?.status === 'running' ? 'bg-amber-400' : terminal?.hasUnreadOutput && !selected ? 'bg-primary' : null;
          return <div key={surface.id} role="presentation" className={cn(frameClass(selected), 'pr-1')}>
            <button id={`${id}-${surface.id}`} type="button" role="tab" data-operate-surface={surface.kind}
              aria-selected={selected} aria-controls={`${id}-panel-${surface.id}`} title={title} tabIndex={selected ? 0 : -1}
              onClick={() => activate(surface.id)}
              onAuxClick={event => {
                if (event.button === 1) closeTab(surface);
              }}
              onKeyDown={event => {
                if (event.key !== 'Delete') { moveFocus(event, surface.id); return; }
                event.preventDefault();
                closeTab(surface);
              }}
              className={tabClass}>
              {surface.kind === 'browser' ? <BrowserTabName tab={surface} /> : <>
                <Icon name={surfaceIcons[surface.kind]} size={14} className={cn('shrink-0', selected && 'text-primary')} />
                <span className="truncate">{name}</span>
                {status && <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', status)} />}
              </>}
            </button>
            <button type="button" tabIndex={selected ? 0 : -1} aria-label={t('implement.operatePanel.closeTab', { name })}
              aria-describedby={`${id}-${surface.id}`} onClick={() => closeTab(surface)}
              className={cn('grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary',
                !selected && '[@media(hover:hover)]:absolute [@media(hover:hover)]:right-0.5 [@media(hover:hover)]:bg-accent [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')}>
              <Icon name="x" size={12} />
            </button>
          </div>;
        })}
      </div>}
      {hasStrip && <PanelHeaderIconButton ref={addButton} icon="plus" label={t('implement.operatePanel.addTab')} aria-expanded={Boolean(menuPosition)}
        aria-haspopup="menu" className={toolbarButtonClass} onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          setMenuPosition(position => position ? null : { left: rect.left, top: rect.bottom + 5 });
        }} />}
      <div ref={setToolbar} className="ml-auto flex shrink-0 items-center gap-1 empty:hidden" />
      {onRefresh && (active?.kind === 'files' || active?.kind === 'file') &&
        <PanelHeaderIconButton icon="refresh-cw" label={t('common.refresh')} className={cn(toolbarButtonClass, 'ml-auto')} onClick={onRefresh} />}
      {active?.kind === 'browser' && !detached && <PanelHeaderIconButton icon={expanded ? 'minimize' : 'expand'}
        label={t(expanded ? 'implement.operatePanel.restore' : 'implement.operatePanel.expand')}
        className={cn(toolbarButtonClass, 'ml-auto')} pressed={expanded} onClick={() => setExpandedTab(expanded ? null : activeId)} />}
    </div>
    {notice}
    {home && <div role="tabpanel" id={`${id}-panel-${HOME}`} aria-labelledby={`${id}-${HOME}`}
      className={cn('min-h-0 flex-1', active && 'hidden')}>{home.content}</div>}
    {!home && !active && <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="grid min-h-full place-items-center px-5 py-5">
        <div className="w-full max-w-64">
          <div className="divide-y divide-border rounded-xl border border-border bg-muted/20 p-1">
            {actions.map(action =>
              <div key={action.id} className="py-0.5 first:pt-0 last:pb-0">
                <button type="button" data-operate-launcher={action.kind} disabled={Boolean(action.unavailable)} onClick={() => run(action)}
                  title={action.unavailable}
                  className={cn(entryClass, 'group h-10 gap-3 rounded-[11px] py-0 pl-1.5 pr-2 text-sm font-medium transition-colors disabled:text-muted-foreground disabled:hover:bg-transparent')}>
                  <span className="grid size-7 shrink-0 place-items-center rounded-[5px] bg-accent/70 text-muted-foreground group-enabled:group-hover:text-primary">
                    <Icon name={action.icon} size={15} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{action.label}</span>
                  <Icon name="chevron-right" size={13} className="shrink-0 text-muted-foreground group-disabled:invisible" />
                </button>
              </div>)}
          </div>
        </div>
      </div>
    </div>}
    {menuPosition && hasStrip && <SidebarMenu position={menuPosition} triggerRef={addButton} onClose={() => setMenuPosition(null)}
      aria-label={t('implement.operatePanel.addTab')} className="w-48">
      {actions.map(action =>
        <button key={action.id} type="button" role="menuitem" data-operate-surface={action.kind} disabled={Boolean(action.unavailable)}
          title={action.unavailable}
          className={cn(entryClass, 'disabled:text-muted-foreground disabled:hover:bg-transparent')} onClick={() => run(action)}>
          <Icon name={action.icon} size={14} className="shrink-0 text-muted-foreground" />
          <span className="truncate">{action.label}</span>
        </button>)}
    </SidebarMenu>}
    {tabs.map(({ surface }) => <div key={surface.id} role="tabpanel" id={`${id}-panel-${surface.id}`} aria-labelledby={`${id}-${surface.id}`}
      className={cn('min-h-0 flex-1', surface.id === activeId ? 'flex flex-col' : 'hidden')}>
      {surface.kind === 'terminal' ? surface.id === activeId && <Suspense fallback={loading}>
        <TerminalPanel tabId={surface.id} toolbar={toolbar} onPreview={url => open(browserTab(url))} />
      </Suspense>
      : surface.kind === 'browser' ? <Suspense fallback={loading}>
        <BrowserPanel session={surface.session} active={surface.id === activeId}
          onNewTab={(url, profile) => open(browserTab(url, profile))} />
      </Suspense>
      : renderSurface?.(surface, open)}
    </div>)}
  </aside>;
}

export default function OperateDetailsPanel() {
  const { target } = useOperateSelection();
  return target ? <RunWorkspacePanel key={target.scope.systemStartId} target={target} /> : null;
}

function RunWorkspacePanel({ target }: { target: WorkflowRunTarget030 }) {
  const { t } = useTranslation();
  const registrations = useSyncExternalStore(subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030, workflowRunAccessSnapshot030);
  const run = resolveRunTerminalTarget(target, registrations);
  const { systemStartId } = target.scope;
  const [revision, setRevision] = useState(0);
  const files = useMemo<FileSource>(() => ({
    list: path => architectLaunch.listFiles(systemStartId, path),
    read: path => architectLaunch.readFile(systemStartId, path),
    openFolder: () => void architectLaunch.openFolder(systemStartId).catch(() => notify.error(t('terminal.runFolderUnavailable'))),
  }), [systemStartId, t]);
  const actions: PanelAction[] = [
    { id: 'files', kind: 'files', icon: 'folder', label: t('implement.operatePanel.files'),
      unavailable: run ? undefined : t('implement.operatePanel.runFilesUnavailable'), create: () => ({ id: 'files', kind: 'files' }) },
    { id: 'terminal', kind: 'terminal', icon: 'terminal', label: t('terminal.title'),
      unavailable: run ? undefined : t('implement.operatePanel.runTerminalUnavailable'),
      create: async () => ({ id: (await useTerminalStore.getState().openRunTab(run!)).id, kind: 'terminal' }) },
    { id: 'browser', kind: 'browser', icon: 'globe', label: t('implement.operatePanel.browser'), create: () => browserTab() },
  ];
  return <WorkspacePanel owner={runTerminalTaskId(systemStartId)} label={t('implement.operatePanel.runViews')}
    actions={actions}
    onRefresh={() => setRevision(value => value + 1)}
    renderSurface={(surface, open) => <div className="min-h-0 flex-1 overflow-auto">
      {surface.kind === 'files' && <WorkspaceFiles source={files} revision={revision} onOpenFile={file => open(fileSurface(file))} />}
      {surface.kind === 'file' && <WorkspaceFilePreview source={files} path={surface.path} revision={revision} />}
    </div>}
    home={{ icon: 'workflow', label: t('implement.operatePanel.run'),
      content: <Suspense fallback={null}><OperateRunPanel target={target} details /></Suspense> }} />;
}
