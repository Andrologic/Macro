import { expect, it, mock, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { modePanelLoaders } from '../../composition/workspaceViews';
import { createDemoRuntime } from '../../demo/runtime';
import { demoProjects } from '../../demo/fixtures';
import { useAppStore } from '../../stores/useAppStore';
import { useChatStore } from '../../stores/useChatStore';
import { useTaskStore } from '../../stores/useTaskStore';
import { useTerminalStore, type TerminalTab } from '../../stores/useTerminalStore';
import { useOperateTabsStore } from '../../stores/useOperateTabsStore';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import type { ImplementTaskCatalog } from '../../services/implementTaskCatalog';
import ImplementCenter from './ImplementCenter';
import OperateNavigator from '../operate/OperateNavigator';
import { configureProductionWorkflowRunAccess030, configureWorkflowRunAccess030, refreshArchiveRunAccess } from '../../services/workflowAgentTasks';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { openClassicTasks, openWorkflowRun030, workflowRunTargetSnapshot030 } from '../../services/operateWorkspace';
import OperateDetailsPanel from './OperateDetailsPanel';

it('loads the normal workspace and reopens the existing chat when switching tasks', async () => {
  const panel = modePanelLoaders.Implement;
  expect(await panel.center?.load()).toBe(ImplementCenter);
  expect(await panel.left?.load()).toBe(OperateNavigator);
  expect(await panel.right?.load()).toBe(OperateDetailsPanel);

  const { invoke } = createDemoRuntime();
  const catalog = await invoke('workspace_list_tasks') as ImplementTaskCatalog;
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const tasks = useTaskStore.getState();
  const terminal = useTerminalStore.getState();
  const operateTabs = useOperateTabsStore.getState();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  let workspaceMissing = false;
  installTauriRuntimeMock((command, args) => {
    if (command === 'fs_stat' && workspaceMissing) return Promise.reject(new Error('Workspace directory missing'));
    return invoke(command, args);
  });

  try {
    useTaskStore.setState({ tasks: catalog.tasks });
    useAppStore.setState({ mode: 'Implement', standaloneProjects: demoProjects, projectGroups: [],
      selectedGroupId: null, selectedProjectId: 'demo-luma', selectedTaskId: 'demo-transcript' });
    await act(async () => useChatStore.getState().initialize());
    expect(useChatStore.getState().hydrationStatus).toBe('ready');
    openClassicTasks();
    await act(async () => root.render(<><ImplementCenter /><OperateDetailsPanel /></>));

    const conversation = host.querySelector('[data-chat-conversation-panel]')!;
    expect(conversation).not.toBeNull();
    expect(conversation.textContent).toContain('Revue produit Luma');
    expect(conversation.querySelector('[data-tour-id="chat-footer"]')?.textContent).toContain('Anna');
    expect(conversation.querySelector('[data-tour-id="implement-terminal-toggle"]')).toBeNull();
    expect(useChatStore.getState().selectedConversationId).toBe('demo-transcript-chat');

    await act(async () => {
      useAppStore.setState({ selectedTaskId: 'demo-audio' });
      await useChatStore.getState().ensureConversationForCurrentMode();
    });
    expect(host.querySelector('[data-chat-conversation-panel]')).toBe(conversation);
    expect(conversation.textContent).toContain('La lecture audio doit reprendre à la dernière position.');
    expect(useChatStore.getState().selectedConversationId).toBe('demo-task-chat');
    let details = host.querySelector('aside')!;
    const clickDetails = async (label: string) => {
      const button = [...details.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
      expect(button).toBeDefined();
      await act(async () => { button!.click(); });
    };
    const getTabs = () => [...details.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const openTab = async (kind: string) => {
      await act(async () => { details.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click(); });
      await act(async () => { document.querySelector<HTMLButtonElement>(`[role="menuitem"][data-operate-surface="${kind}"]`)!.click(); });
    };
    expect(getTabs()).toHaveLength(0);
    expect([...details.querySelectorAll<HTMLButtonElement>('[data-operate-launcher]')]
      .map(button => button.dataset.operateLauncher)).toEqual(['browser', 'terminal', 'changes', 'files']);
    expect(details.querySelector('button[aria-haspopup="menu"]')).toBeNull();
    await act(async () => { details.querySelector<HTMLButtonElement>('[data-operate-launcher="changes"]')!.click(); });
    expect(details.querySelector('[data-operate-launcher]')).toBeNull();
    expect(details.textContent).toContain('src/audio/player.ts');
    await clickDetails('src/audio/player.ts+1−0');
    expect(details.textContent).toContain('await player.seek(position)');
    expect(host.querySelector('[data-chat-conversation-panel]')).toBe(conversation);
    await openTab('files');
    await clickDetails('src');
    await clickDetails('audio');
    await clickDetails('player.ts');
    expect(getTabs().map(tab => tab.dataset.operateSurface)).toEqual(['changes', 'files', 'file']);
    expect(getTabs().at(-1)?.getAttribute('aria-selected')).toBe('true');

    await act(async () => { await import('./OperateBrowserPanel'); });
    await openTab('browser');
    const address = details.querySelector<HTMLInputElement>('input[inputmode="url"]')!;
    const submitAddress = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(address, value);
        address.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
      await act(async () => {
        address.form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
    };
    await submitAddress('javascript:alert(1)');
    expect(details.querySelector('iframe')).toBeNull();
    await submitAddress('[::1]:4173');
    expect(details.querySelector('iframe')?.getAttribute('src')).toBe('http://[::1]:4173/');
    await submitAddress('https://tauri.localhost./');
    expect(details.querySelector('iframe')?.getAttribute('src')).toBe('http://[::1]:4173/');
    await submitAddress('localhost:4173');
    const frame = details.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe('http://localhost:4173/');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');

    await openTab('browser');
    expect(getTabs().filter(tab => tab.dataset.operateSurface === 'browser')).toHaveLength(2);
    const newBrowser = getTabs().at(-1)!;
    await act(async () => {
      newBrowser.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    expect(getTabs().at(-1)?.textContent).toBe('localhost:4173');
    expect(details.querySelector('iframe')).toBe(frame);

    mock.module('../../services/terminalRuntime', () => ({
      default: { attachTab: () => undefined, detachTab: () => undefined, syncTab: () => undefined,
        focusTab: () => undefined, resizeTab: () => undefined, clearSearch: () => undefined },
    }));
    await act(async () => {
      useAppStore.getState().setRightPanelOpen(false);
      // A command that asks to be seen opens its own tab.
      const reveal = { id: 'build', kind: 'manual', purpose: 'manual', taskId: 'demo-audio', projectId: 'demo-luma', projectName: 'Luma',
        title: 'Luma', status: 'idle', snapshot: '', hasLiveSession: true, lastExitCode: null } as unknown as TerminalTab;
      useTerminalStore.setState({ tabs: { build: reveal }, tabOrder: ['build'], activeTabId: 'build', panelOpen: true });
      await import('../terminal/TerminalPanel');
    });
    expect(useAppStore.getState().isRightPanelOpen).toBe(true);
    expect(getTabs().find(tab => tab.dataset.operateSurface === 'terminal')?.getAttribute('aria-selected')).toBe('true');
    expect(details.querySelector('[data-tour-id="terminal-panel"]')).not.toBeNull();
    expect(conversation.querySelector('[data-tour-id="terminal-panel"]')).toBeNull();
    await act(async () => { getTabs().find(tab => tab.dataset.operateSurface === 'files')!.click(); });
    expect(useTerminalStore.getState().panelOpen).toBe(false);
    expect(details.querySelector('iframe')).toBe(frame);
    expect(details.textContent).toContain('player.ts');

    await act(async () => {
      useAppStore.setState({ selectedTaskId: 'demo-transcript' });
      await useChatStore.getState().ensureConversationForCurrentMode();
    });
    expect(useChatStore.getState().selectedConversationId).toBe('demo-transcript-chat');
    expect(conversation.textContent).toContain('Revue produit Luma');
    details = host.querySelector('aside')!;
    expect(details.textContent).not.toContain('player.ts');
    expect(getTabs()).toHaveLength(0);
    expect(details.querySelector('[data-operate-launcher]')).not.toBeNull();
    expect(details.querySelector('iframe')).toBeNull();
    await act(async () => {
      useAppStore.setState({ selectedTaskId: 'demo-audio' });
      await useChatStore.getState().ensureConversationForCurrentMode();
    });
    details = host.querySelector('aside')!;
    expect(getTabs().map(tab => tab.dataset.operateSurface)).toEqual(['changes', 'files', 'file', 'browser', 'terminal']);
    expect(details.querySelector('iframe')?.getAttribute('src')).toBe('http://localhost:4173/');
    expect(getTabs().find(tab => tab.getAttribute('aria-selected') === 'true')?.dataset.operateSurface).toBe('files');

    // The agent view keeps the classic task selected, even when its panel is hidden.
    const browser = useOperateTabsStore.getState().byTask.get('demo-audio')!.tabs.find(tab => tab.kind === 'browser')!;
    const detach = spyOn(browser.session, 'setDetached');
    await act(async () => openWorkflowRun030(null));
    expect(useAppStore.getState().selectedTaskId).toBe('demo-audio');
    expect(detach).toHaveBeenCalledWith(false);
    expect(host.querySelector('iframe')).toBeNull();
    await act(async () => openClassicTasks());
    details = host.querySelector('aside')!;
    expect(details.querySelector('iframe')?.getAttribute('src')).toBe('http://localhost:4173/');
    expect(useOperateTabsStore.getState().byTask.get('demo-audio')!.tabs).toContain(browser);

    for (const tab of getTabs()) {
      await act(async () => {
        tab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
      });
    }
    expect(getTabs()).toHaveLength(0);
    expect(useAppStore.getState().isRightPanelOpen).toBe(false);
    expect(useTerminalStore.getState().panelOpen).toBe(false);
    const disabledKinds = (selector: string, key: 'operateLauncher' | 'operateSurface') =>
      [...document.querySelectorAll<HTMLButtonElement>(selector)].map(button => button.dataset[key]);
    await act(async () => useAppStore.setState({
      standaloneProjects: demoProjects.map(project => ({ ...project, isReadOnly: true })),
    }));
    expect(disabledKinds('[data-operate-launcher]:disabled', 'operateLauncher')).toEqual(['terminal']);
    workspaceMissing = true;
    await act(async () => useAppStore.setState({ standaloneProjects: demoProjects }));
    expect(disabledKinds('[data-operate-launcher]:disabled', 'operateLauncher')).toEqual(['terminal', 'changes', 'files']);
    await act(async () => useAppStore.setState({
      standaloneProjects: demoProjects.map(project => ({ ...project, isReadOnly: true })),
    }));
    await act(async () => useTerminalStore.getState().setPanelOpen(true));
    expect(useAppStore.getState().isRightPanelOpen).toBe(false);
    expect(useTerminalStore.getState().panelOpen).toBe(false);
    expect(getTabs()).toHaveLength(0);
    await act(async () => details.querySelector<HTMLButtonElement>('[data-operate-launcher="browser"]')!.click());
    await act(async () => details.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click());
    expect(disabledKinds('[role="menuitem"][data-operate-surface]:disabled', 'operateSurface')).toEqual(['terminal', 'changes', 'files']);
    await act(async () => useAppStore.setState({ selectedTaskId: null }));
    expect(host.querySelector('aside')).toBeNull();
    await act(async () => useTerminalStore.getState().setPanelOpen(true));
    expect(useTerminalStore.getState().panelOpen).toBe(false);
    expect(useAppStore.getState().isRightPanelOpen).toBe(false);
    expect(useOperateTabsStore.getState().byTask.has('')).toBe(false);
  } finally {
    await act(async () => root.unmount());
    openWorkflowRun030(null);
    host.remove();
    useChatStore.getState().stopSubscriptions();
    await useChatStore.getState().drainSubscriptions();
    useChatStore.setState(chat);
    useAppStore.setState(app);
    useTaskStore.setState(tasks);
    useTerminalStore.setState(terminal);
    useOperateTabsStore.setState(operateTabs);
    mock.restore();
    removeTauriRuntimeMock();
  }
});

it('keeps the mounted chat, delivery, draft and details on the selected instance across two runs', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const app = useAppStore.getState();
  const tasks = useTaskStore.getState();
  const inbox = useOperateInboxStore.getState();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const sent: unknown[] = [];
  const terminal = useTerminalStore.getState();
  const operateTabs = useOperateTabsStore.getState();
  mock.module('../../services/terminalRuntime', () => ({ default: {
    attachTab: () => undefined, detachTab: () => undefined, updateTab: () => undefined, syncTab: () => undefined,
    focusTab: () => undefined, resizeTab: () => undefined, clearSearch: () => undefined,
  } }));
  installTauriRuntimeMock((command, args) => {
    if (command === 'execution_deliver030') sent.push(args);
    return invoke(command, args);
  });
  const chat = () => host.querySelector<HTMLElement>('[data-chat-conversation-panel]')!;
  const input = () => chat().querySelector('textarea')!;
  const type = async (value: string) => act(async () => {
    const field = input();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  const openRun = async (name: string) => {
    if (!host.querySelector('select[data-operate-run-filter]')) {
      await act(async () => host.querySelector<HTMLButtonElement>('[data-tour-id="implement-task-filters"]')!.click());
    }
    const select = host.querySelector<HTMLSelectElement>('select[data-operate-run-filter]')!;
    const option = [...select.options].find(item => item.textContent?.includes(name))!;
    expect(option).toBeDefined();
    await act(async () => {
      select.value = option.value;
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
  };
  const openAgent = async (label: string) => {
    const button = [...host.querySelectorAll<HTMLButtonElement>('nav [data-operate-open-thread]')]
      .find(item => item.textContent?.includes(label))!;
    await act(async () => button.click());
  };
  try {
    // Exercise a mixed queue explicitly. The Architect demo only seeds AGSDL executions.
    const catalog = await createDemoRuntime().invoke('workspace_list_tasks') as ImplementTaskCatalog;
    useTaskStore.setState({ tasks: catalog.tasks });
    useAppStore.setState({ mode: 'Implement', standaloneProjects: demoProjects, projectGroups: [], selectedTaskId: 'demo-audio' });
    openWorkflowRun030(null);
    // The mocked runtime has no event bus, so the store starts already initialized.
    useTerminalStore.setState({ initialized: true, tabs: {}, tabOrder: [] });
    configureProductionWorkflowRunAccess030();
    for (const name of ['First desk', 'Second desk']) await invoke('architect_launch_start', { request: {
      version: { blueprintId: 'support-desk', number: 1 }, configuration: { workingFolder: null }, name,
    } });
    await refreshArchiveRunAccess();
    await import('../operate/OperateRunPanel');
    await act(async () => root.render(<><OperateNavigator /><ImplementCenter /><OperateDetailsPanel /></>));
    const cardsBeforeSelection = [...host.querySelectorAll<HTMLButtonElement>('nav [data-operate-open-thread]')];
    expect(host.querySelector('nav [data-tour-id="implement-task-card"]')).not.toBeNull();
    const agent = cardsBeforeSelection.find(button => button.textContent?.includes('Commandes'))!;
    expect(agent).toBeDefined();
    await act(async () => agent.click());
    expect([...host.querySelectorAll('nav [data-operate-open-thread]')]).toEqual(cardsBeforeSelection);
    await openRun('First desk');
    await openAgent('Commandes');
    expect(chat().querySelector('select')).toBeNull();
    const first = workflowRunTargetSnapshot030()!;
    expect(first.instanceId).toBe('thread-orders');
    expect(host.querySelector('[data-operate-launcher]')).toBeNull();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    // Each run opens its own shells beside its conversation.
    const runTabs = () => [...host.querySelectorAll<HTMLButtonElement>('aside [role="tab"]')];
    const addRunTab = async (kind: string, count: number) => {
      await act(async () => host.querySelector<HTMLButtonElement>('[role="tablist"] + button[aria-haspopup="menu"]')!.click());
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[role="menuitem"][data-operate-surface="${kind}"]`)!.click();
        for (let wait = 0; wait < 50 && runTabs().length < count; wait += 1) await new Promise(resolve => setTimeout(resolve, 10));
      });
    };
    expect(runTabs().map(tab => tab.dataset.operateSurface)).toEqual(['home']);
    await addRunTab('terminal', 2);
    await addRunTab('terminal', 3);
    await addRunTab('browser', 4);
    expect(runTabs().map(tab => tab.textContent)).toEqual(
      ['implement.operatePanel.run', 'terminal.title', 'terminal.title 2', 'implement.operatePanel.browser']);
    expect(Object.values(useTerminalStore.getState().tabs)).toMatchObject([
      { taskId: `agsdl-run:${first.scope.systemStartId}`, title: 'First desk' }, { title: 'First desk #2' },
    ]);
    expect(useTerminalStore.getState().panelOpen).toBe(false);
    await act(async () => { runTabs()[1].click(); await import('../terminal/TerminalPanel'); });
    expect(host.querySelectorAll('[data-tour-id="terminal-panel"]')).toHaveLength(1);
    expect(useTerminalStore.getState().panelOpen).toBe(true);
    // Closing a terminal tab ends that terminal and shows its neighbor.
    await act(async () => runTabs()[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true })));
    expect(runTabs().map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    expect(Object.values(useTerminalStore.getState().tabs)).toMatchObject([{ title: 'First desk #2' }]);
    await act(async () => runTabs()[0].click());
    expect(host.querySelector('[data-tour-id="terminal-panel"]')).toBeNull();
    expect(useTerminalStore.getState().panelOpen).toBe(false);
    await type('Commande en attente');
    await openRun('Second desk');
    await openAgent('Commandes');
    expect(workflowRunTargetSnapshot030()?.scope.systemStartId).not.toBe(first.scope.systemStartId);
    expect(input().value).toBe('');
    expect(runTabs()).toHaveLength(1);
    await openRun('First desk');
    await openAgent('Retours');
    expect(input().value).toBe('');
    await openRun('First desk');
    await openAgent('Commandes');
    expect(input().value).toBe('Commande en attente');
    await act(async () => { await refreshArchiveRunAccess(); });
    expect(input().readOnly).toBe(false);
    const send = input().form!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(send.disabled).toBe(false);
    await act(async () => { send.click(); });
    await act(async () => { await refreshArchiveRunAccess(); });
    expect(sent).toMatchObject([{ request: { agentName: 'orders', scope: { systemStartId: first.scope.systemStartId } } }]);
    expect(input().value).toBe('');
    expect(chat().textContent).toContain('Commande en attente');
    expect(chat().textContent).toContain('référence de votre commande');
    await openRun('Second desk');
    await openAgent('Commandes');
    expect(chat().textContent).not.toContain('Commande en attente');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    configureWorkflowRunAccess030(undefined);
    openWorkflowRun030(null);
    useOperateInboxStore.setState(inbox);
    useTerminalStore.setState(terminal);
    useOperateTabsStore.setState(operateTabs);
    mock.restore();
    useTaskStore.setState(tasks);
    useAppStore.setState(app);
    removeTauriRuntimeMock();
  }
});

it('invites to launch a system unless the queue shows a task to select', async () => {
  const app = useAppStore.getState();
  const tasks = useTaskStore.getState();
  const inbox = useOperateInboxStore.getState();
  const { invoke } = createDemoRuntime();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const message = () => host.querySelector('[data-center] [data-empty-state] p')?.textContent;
  const cards = () => host.querySelectorAll('[data-tour-id="implement-task-card"]').length;
  installTauriRuntimeMock(invoke);
  try {
    const catalog = await invoke('workspace_list_tasks') as ImplementTaskCatalog;
    const task = { ...catalog.tasks.find(item => item.id === 'demo-audio')!, draft: false, needs_revalidation: false };
    openWorkflowRun030(null);
    useAppStore.setState({ mode: 'Implement', standaloneProjects: demoProjects, projectGroups: [], selectedTaskId: null });
    useTaskStore.setState({ tasks: [] });
    await act(async () => root.render(<><OperateNavigator /><div data-center><ImplementCenter /></div></>));
    const empty = message();
    expect(empty).toBeTruthy();
    // The queue hides finished tasks by default, so there is still nothing to select.
    await act(async () => useTaskStore.setState({ tasks: [{ ...task, status: 'Completed', merge_workflow_summary: undefined }] }));
    expect(cards()).toBe(0);
    expect(message()).toBe(empty);
    await act(async () => useTaskStore.setState({ tasks: [{ ...task, status: 'Pending' }] }));
    expect(cards()).toBe(1);
    expect(message()).not.toBe(empty);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useAppStore.setState(app);
    useTaskStore.setState(tasks);
    useOperateInboxStore.setState(inbox);
    removeTauriRuntimeMock();
  }
});

it('shows and opens the files a run produced, by run and relative path only', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const operateTabs = useOperateTabsStore.getState();
  const terminal = useTerminalStore.getState();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const reads: unknown[] = [];
  let failure: Error | null = null;
  installTauriRuntimeMock((command, args) => {
    if (command === 'architect_launch_list_files' || command === 'architect_launch_read_file') {
      reads.push(args);
      if (failure) return Promise.reject(failure);
      if (args?.path === 'comptes-rendus/scan.md') return Promise.resolve({ content: '', is_binary: true, language: 'binary', size: 3 });
    }
    return invoke(command, args);
  });
  const click = async (find: () => HTMLElement | null | undefined) => {
    await act(async () => {
      for (let wait = 0; wait < 50 && !find(); wait += 1) await new Promise(resolve => setTimeout(resolve, 10));
      find()!.click();
      await new Promise(resolve => setTimeout(resolve, 10));
    });
  };
  const row = (name: string) => () => [...host.querySelectorAll<HTMLElement>('aside li button')].find(item => item.textContent === name);
  const openFiles = async () => {
    await click(() => host.querySelector<HTMLElement>('[role="tablist"] + button[aria-haspopup="menu"]'));
    await click(() => document.querySelector<HTMLElement>('[role="menuitem"][data-operate-surface="files"]'));
  };
  const tabs = () => [...host.querySelectorAll<HTMLElement>('aside [role="tab"]')].map(tab => tab.dataset.operateSurface);
  try {
    useTerminalStore.setState({ initialized: true, tabs: {}, tabOrder: [] });
    configureProductionWorkflowRunAccess030();
    await refreshArchiveRunAccess();
    const { runs } = await invoke('execution_list_runs030', { request: { owner: { projectId: 'macro:architect-archive', planId: 'catalogue', branch: 'versions' } } }) as
      { runs: { systemStartId: string; source: never }[] };
    const { systemStartId, source } = runs.find(run => run.systemStartId.endsWith('catalogue-done'))!;
    openWorkflowRun030({ scope: { systemStartId, source } });
    await act(async () => root.render(<OperateDetailsPanel />));
    await openFiles();
    await click(row('comptes-rendus'));
    await click(row('summarize.md'));
    expect(tabs()).toEqual(['home', 'files', 'file']);
    expect(reads).toEqual([{ systemStartId, path: '' }, { systemStartId, path: 'comptes-rendus' },
      { systemStartId, path: 'comptes-rendus/summarize.md' }]);
    await click(() => host.querySelector<HTMLElement>('[data-operate-surface="files"][role="tab"]'));
    await click(row('scan.md'));
    expect(host.textContent).toContain('implement.operatePanel.previewUnavailable');

    failure = new Error('RUN_FOLDER_UNAVAILABLE');
    await click(() => host.querySelector<HTMLElement>('aside button[aria-label="common.refresh"]'));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('terminal.runFolderUnavailable');

    // A run that lives on another machine has no local folder to show.
    await act(async () => openWorkflowRun030({ scope: { systemStartId, source }, machineId: 'office' }));
    await click(() => host.querySelector<HTMLElement>('[role="tablist"] + button[aria-haspopup="menu"]'));
    expect(document.querySelector<HTMLButtonElement>('[role="menuitem"][data-operate-surface="files"]')?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    configureWorkflowRunAccess030(undefined);
    openWorkflowRun030(null);
    useTerminalStore.setState(terminal);
    useOperateTabsStore.setState(operateTabs);
    removeTauriRuntimeMock();
  }
});
