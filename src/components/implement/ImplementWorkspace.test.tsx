import { expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { modePanelLoaders } from '../../composition/workspaceViews';
import { createDemoRuntime } from '../../demo/runtime';
import { useAppStore } from '../../stores/useAppStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { useOperateTabsStore } from '../../stores/useOperateTabsStore';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import ImplementCenter from './ImplementCenter';
import OperateNavigator from '../operate/OperateNavigator';
import OperateServerNavigator from '../operate/OperateServerNavigator';
import { configureProductionWorkflowRunAccess030, configureWorkflowRunAccess030, refreshArchiveRunAccess } from '../../services/workflowRunAccess';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { openWorkflowRun030, workflowRunTargetSnapshot030 } from '../../services/operateWorkspace';
import OperateDetailsPanel from './OperateDetailsPanel';

it('loads the workspace panels', async () => {
  const panel = modePanelLoaders.Implement;
  expect(await panel.center?.load()).toBe(ImplementCenter);
  expect(await panel.left?.load()).toBe(OperateServerNavigator);
  expect(await panel.right?.load()).toBe(OperateDetailsPanel);
});

it('keeps the mounted chat, delivery, draft and details on the selected instance across two runs', async () => {
  const { invoke } = createDemoRuntime();
  const app = useAppStore.getState();
  const inbox = useOperateInboxStore.getState();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const sent: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let failNext = false;
  const terminal = useTerminalStore.getState();
  const operateTabs = useOperateTabsStore.getState();
  mock.module('../../services/terminalRuntime', () => ({ default: {
    attachTab: () => undefined, detachTab: () => undefined, updateTab: () => undefined, syncTab: () => undefined,
    focusTab: () => undefined, resizeTab: () => undefined, clearSearch: () => undefined,
  } }));
  installTauriRuntimeMock((command, args) => {
    if (command === 'execution_deliver030') {
      sent.push(args);
      if (sent.length === 1) return gate.then(() => invoke(command, args));
      if (failNext) { failNext = false; return Promise.reject(new Error('Delivery failed')); }
    }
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
    useAppStore.setState({ mode: 'Implement' });
    openWorkflowRun030(null);
    // The mocked runtime has no event bus, so the store starts already initialized.
    useTerminalStore.setState({ initialized: true, tabs: {}, tabOrder: [] });
    configureProductionWorkflowRunAccess030();
    for (const name of ['First desk', 'Second desk']) await invoke('architect_launch_start', { request: {
      version: { blueprintId: 'support-desk', number: 1 }, configuration: { workingFolder: null }, expectedAutomaticWorkingFolder: '/demo/Documents/Macro', name,
    } });
    await refreshArchiveRunAccess();
    await import('../operate/OperateRunPanel');
    await act(async () => root.render(<><OperateNavigator /><ImplementCenter /><OperateDetailsPanel /></>));
    const cardsBeforeSelection = [...host.querySelectorAll<HTMLButtonElement>('nav [data-operate-open-thread]')];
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
    expect(send.disabled).toBe(true);
    await openRun('Second desk');
    await openAgent('Commandes');
    expect(input().readOnly).toBe(false);
    await openRun('First desk');
    await openAgent('Commandes');
    expect(input().value).toBe('Commande en attente');
    expect(input().readOnly).toBe(true);
    const returnedSend = input().form!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(returnedSend.disabled).toBe(true);
    await act(async () => { returnedSend.click(); });
    expect(sent).toHaveLength(1);
    await act(async () => { release(); await gate; });
    await act(async () => { await refreshArchiveRunAccess(); });
    expect(sent).toMatchObject([{ request: { agentName: 'orders', scope: { systemStartId: first.scope.systemStartId } } }]);
    expect(input().value).toBe('');
    expect(chat().textContent).toContain('Commande en attente');
    expect(chat().textContent).toContain('référence de votre commande');
    await type('Une autre demande');
    failNext = true;
    await act(async () => { input().form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
    await act(async () => { await refreshArchiveRunAccess(); });
    expect(input().value).toBe('Une autre demande');
    expect(input().readOnly).toBe(false);
    expect(chat().querySelector('[role="alert"]')).not.toBeNull();
    await openRun('Second desk');
    await openAgent('Commandes');
    await openRun('First desk');
    await openAgent('Commandes');
    expect(input().value).toBe('Une autre demande');
    await act(async () => { input().form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
    await act(async () => { await refreshArchiveRunAccess(); });
    expect(sent).toHaveLength(3);
    expect((sent[1] as { request: { deliveryId: string } }).request.deliveryId)
      .toBe((sent[2] as { request: { deliveryId: string } }).request.deliveryId);
    expect(input().value).toBe('');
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
    useAppStore.setState(app);
    removeTauriRuntimeMock();
  }
});

it('invites to launch a blueprint while nothing runs', async () => {
  const app = useAppStore.getState();
  const inbox = useOperateInboxStore.getState();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  installTauriRuntimeMock(async command => {
    if (['execution_list_project_scopes030', 'architect_launch_run_systems'].includes(command)) return [];
    throw new Error('Unexpected command ' + command);
  });
  try {
    openWorkflowRun030(null);
    useAppStore.setState({ mode: 'Implement' });
    await act(async () => root.render(<><OperateNavigator /><div data-center><ImplementCenter /></div></>));
    expect(host.querySelector('[data-center] [data-empty-state] p')?.textContent).toBeTruthy();
    expect(host.querySelector('nav [data-operate-open-thread]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useAppStore.setState(app);
    useOperateInboxStore.setState(inbox);
    removeTauriRuntimeMock();
  }
});

it('shows and opens the files a run produced, by run and relative path only', async () => {
  const { invoke } = createDemoRuntime();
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
