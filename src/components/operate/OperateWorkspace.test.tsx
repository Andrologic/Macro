import { afterEach, expect, it, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createWorkspaceSession, workspaceDefinitions } from '../../domains/shell/workspace';
import { resolveWorkspaceView } from '../../composition/workspaceViews';
import { configureProductionWorkflowRunAccess030, configureWorkflowRunAccess030, getWorkflowRunAccess030, loadWorkflowAgentTasks, openWorkflowRun030, projectWorkflowAgentTasks030, refreshArchiveRunAccess, workflowAgentTaskId, workflowRunAccessSnapshot030, workflowRunTargetSnapshot030 } from '../../services/workflowAgentTasks';
import { inspectionFixture030, monitorFixture030 } from '../../services/agsdl/runInspection030.testSupport';
import { nativeAgentRunFixture030, nativeTransportFor030 } from '../../services/agsdl/runAccess030.testSupport';
import { ARCHIVE_RUN_PROJECT } from '../../services/ipc/architectLaunch';
import { createRunInspectionAccess030 } from '../../services/agsdl/runAccess030';
import { WorkflowAttentionNotifications } from '../notifications/WorkflowAttentionNotifications';
import { notify } from '../ui/toastService';
import { WorkflowRunView030 } from '../agsdl/WorkflowRunView030';
import i18n from '../../i18n';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import type { RunHumanRequest030 } from '../../types/agsdlRunUi030';
import { services } from '../../services';
import { defaultDesign } from '../../services/agsdl/design';
import { buildImplementTaskCatalog } from '../../services/implementTaskCatalog';
import { createLoadImplementTaskCatalog } from '../../services/loadImplementTaskCatalog';
import type { ArchitectPlanRecord } from '../../services/architectPlanService';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { useAppStore } from '../../stores/useAppStore';
import { useTaskStore } from '../../stores/useTaskStore';
import { createDemoRuntime } from '../../demo/runtime';
import OperateCenter from './OperateCenter';
import OperateNavigator from './OperateNavigator';

let root: Root | undefined;
let host: HTMLDivElement;
// A run is its row (`[data-operate-run]`) plus, once unfolded, the list of its threads next to it.
const runRows = () => [...host.querySelectorAll<HTMLElement>('nav [data-operate-run]')];
const runTitle = (row: HTMLElement) => row.querySelector<HTMLButtonElement>(':scope > button:not([aria-expanded])')!;
const unfold = async (row: HTMLElement) => { await act(async () => row.querySelector<HTMLButtonElement>(':scope > button[aria-expanded]')!.click()); };
const threadsOf = (row: HTMLElement) => row.parentElement!.querySelector<HTMLButtonElement>('[data-operate-open-thread]')!;
const originalApp = useAppStore.getState();
const originalTasks = useTaskStore.getState();
afterEach(() => {
  act(() => root?.unmount()); host?.remove();
  window.localStorage.clear();
  configureWorkflowRunAccess030(undefined);
  openWorkflowRun030(null);
  useOperateInboxStore.setState({ conversation: undefined });
  useAppStore.setState(originalApp);
  useTaskStore.setState(originalTasks);
});

it('restores the Implement view, filters code tasks and opens the exact run and agent', async () => {
  const first = inspectionFixture030('run-1');
  const second = inspectionFixture030('run-2');
  const empty = inspectionFixture030('run-empty');
  const emptyRun = { ...empty, state: { ...empty.state, instances: [] } };
  const owner = first.capture.source.owner;
  const scope = { owner, conversationId: 'design-conversation' };
  const access = monitorFixture030(first, second, emptyRun);
  configureWorkflowRunAccess030(() => ({ access }));
  getWorkflowRunAccess030(scope);
  const plan = { id: owner.planId, targetBranch: owner.branch, projectId: owner.projectId, title: 'Review system', status: 'draft' } as ArchitectPlanRecord;
  const tasks = [first, second].flatMap(run => projectWorkflowAgentTasks030(plan, run));
  const legacy = { ...tasks[0], id: 'legacy', title: 'Legacy development task', task_source: 'standalone' as const, workflow_execution: undefined };
  useTaskStore.setState({ tasks: [legacy, ...tasks] });
  const project = { id: owner.projectId, name: 'Project' } as typeof originalApp.standaloneProjects[number];
  useAppStore.setState({ mode: 'Implement', selectedTaskId: legacy.id, standaloneProjects: [project], projectGroups: [] });
  const session = createWorkspaceSession(workspaceDefinitions.Implement, {
    agentType: 'build', taskId: legacy.id, projectId: project.id, groupId: null, conversationId: null, planId: null,
  });
  const view = resolveWorkspaceView(session, 'view.implement');
  expect(view?.label).toBe('Operate');
  expect(view?.panels.right).toBeUndefined();
  expect(await view!.panels.left!.load()).toBe(OperateNavigator);
  expect(await view!.panels.center!.load()).toBe(OperateCenter);

  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<><OperateNavigator /><OperateCenter /></>));
  expect(runRows().some(row => row.textContent?.includes(legacy.title))).toBe(false);
  const rows = runRows();
  expect(rows).toHaveLength(3);
  const emptyRow = rows.find(row => !row.querySelector(':scope > button[aria-expanded]'))!;
  await act(async () => runTitle(emptyRow).click());
  expect(useOperateInboxStore.getState().conversation).toMatchObject({ scope: { systemStartId: 'run-empty' }, conversationId: scope.conversationId });
  await unfold(rows[1]);
  await act(async () => threadsOf(rows[1]).click());
  expect(useAppStore.getState().selectedTaskId).toBe(legacy.id);
  expect(access.reads).toContain('run-2');
  expect(access.reads).not.toContain('run-1');
  expect(host.querySelector('[role="region"][aria-label="Agent instance"] [data-chat-conversation-header] h1')?.textContent).toBe('worker');
});

it('discovers two runs and a later human request while Operate stays mounted', async () => {
  const first = await nativeAgentRunFixture030('first', 'running');
  const second = await nativeAgentRunFixture030('second', 'running');
  const { transport, calls, scope } = nativeTransportFor030(first, second);
  const plan: ArchitectPlanRecord = {
    id: scope.owner.planId, slug: 'workflow', title: 'Workflow', description: '', status: 'draft',
    targetBranch: scope.owner.branch, projectIds: [scope.owner.projectId], conversationId: scope.conversationId,
    createdAt: '', updatedAt: '', nodes: [], predictedBranches: [],
    agsdl: { revision: 1, source: first.capture.authoredSource, annexes: {}, design: {
      ...defaultDesign(), origin: { planId: 'blueprint', branchName: scope.owner.branch, name: 'Blueprint', revision: 1 },
    } },
  };
  const project = { id: scope.owner.projectId, name: 'Project' } as typeof originalApp.standaloneProjects[number];
  let plans: ArchitectPlanRecord[] = [];
  let runs: (typeof first)[] = [];
  let requested = false;
  let failSecond = false;
  transport.listExecutionRuns030 = async () => {
    calls.push('discovery');
    return { runs: runs.map(run => run.summary), nextCursor: null };
  };
  const readIntents = transport.readExecutionIntentsVersioned;
  transport.readExecutionIntentsVersioned = request => runs.length ? readIntents(request) : Promise.resolve([]);
  const readProjection = transport.readExecutionRuntimeProjection030;
  transport.readExecutionRuntimeProjection030 = (request, page) => {
    if (failSecond && request.systemStartId === second.scope.systemStartId) throw new Error('Projection offline');
    return readProjection(request, page);
  };
  const humanScope = { systemStartId: second.scope.systemStartId, source: second.scope.source };
  const human: RunHumanRequest030 = {
    scope: humanScope, id: 'human-second', revision: '1', workIds: ['activation-1'],
    occurrences: [{ workId: 'activation-1', activation: { kind: 'available', scope: second.scope, activationId: 'activation-1' } }],
    content: { kind: 'flowChoice', title: 'Continue?', description: '', messageJson: '{}', choices: ['continue'] },
    state: { kind: 'open' }, clock: { kind: 'unavailable', gap: 'human-clock-observation' },
  };
  transport.readExecutionHumans030 = async query => {
    const requests = requested && query.systemStartId === humanScope.systemStartId ? [{
      id: human.id, revision: human.revision, workIds: ['activation-1'], status: 'open' as const,
      content: { kind: 'plan' as const, plan: 'Continue?' }, flowJson: JSON.stringify(human),
    }] : [];
    return { scope: query, cursor: String(requests.length), requests, total: String(requests.length), nextPage: null };
  };
  configureWorkflowRunAccess030(candidate => ({
    access: createRunInspectionAccess030({ owner: candidate.owner, conversationId: candidate.conversationId! }, transport),
  }));
  const loadCatalog = createLoadImplementTaskCatalog({
    getAppState: () => useAppStore.getState(),
    listArchitectPlans: async () => ({ activePlanId: null, plans: plans.map(plan => ({ ...plan, hasAgsdl: true, nodeCount: 0 })) }),
    listArchitectPlanTargetBranches: async () => [scope.owner.branch],
    getArchitectPlan: async (_branch, id) => plans.find(plan => plan.id === id) ?? null,
    getGitFlowBaseBranch: () => scope.owner.branch,
    resolveTargetBranch: () => scope.owner.branch,
    buildImplementTaskCatalog,
    loadWorkflowAgentTasks: (plans, projects) => loadWorkflowAgentTasks(plans, projects, {
      runs: async () => { throw new Error('Operate must discover 0.3 runs through the shared access'); },
      snapshot: transport.readExecutionSnapshot030,
    }),
  });
  const list = spyOn(services, 'listTasks').mockImplementation(options => loadCatalog([], options));
  installTauriRuntimeMock();
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  let onScheduled: (() => void) | undefined;
  const schedule = globalThis.setTimeout;
  const scheduleSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay !== 3000 || typeof callback !== 'function') return schedule(callback, delay, ...args);
    const id = schedule(() => {}, 60_000);
    timers.set(id, () => callback(...args));
    onScheduled?.();
    return id;
  }) as typeof setTimeout);
  const clearSpy = spyOn(globalThis, 'clearTimeout');
  const tick = async () => {
    expect(timers.size).toBe(1);
    const [id, callback] = timers.entries().next().value!;
    timers.delete(id);
    clearTimeout(id);
    await act(async () => {
      const finished = new Promise<void>(resolve => { onScheduled = resolve; });
      callback();
      await finished;
      onScheduled = undefined;
    });
  };
  useAppStore.setState({ mode: 'Chat', selectedTaskId: null, standaloneProjects: [project], projectGroups: [] });
  useTaskStore.setState({ tasks: [], isLoading: false });
  const stop = useTaskStore.getState().startAppSync();
  const attention = spyOn(notify, 'actionRequired').mockReturnValue('synthetic-attention');
  try {
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => {
      useAppStore.setState({ mode: 'Implement' });
      root!.render(<><OperateNavigator /><OperateCenter /><WorkflowAttentionNotifications /></>);
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith({ persistedOnly: true });
    expect(runRows()).toHaveLength(0);
    expect(workflowRunAccessSnapshot030()).toHaveLength(0);
    plans = [plan];
    runs = [first];
    await tick();
    expect(runRows()).toHaveLength(1);
    expect(useTaskStore.getState().tasks.map(task => task.id)).toEqual([workflowAgentTaskId('first', 'native-instance')]);
    const registry = workflowRunAccessSnapshot030();

    runs.push(second);
    await tick();
    expect(workflowRunAccessSnapshot030()).toBe(registry);
    expect(runRows()).toHaveLength(2);
    expect(useTaskStore.getState().planSummaries[0]?.taskCount).toBe(2);
    expect(useTaskStore.getState().tasks.map(task => task.id)).toEqual([
      workflowAgentTaskId('first', 'native-instance'), workflowAgentTaskId('second', 'native-instance'),
    ]);

    requested = true;
    second.summary.revision = second.runtime.revision = '9007199254740994';
    const instance = second.runtime.items.find(item => item.kind === 'instance')!;
    if (instance.kind !== 'instance') throw new Error('Missing native instance');
    second.runtime.items.splice(1, 0, { kind: 'instance', value: {
      ...instance.value, id: 'other-instance', currentActivationId: null, discarded: true,
    } });
    second.runtime.total = '3';
    await tick();
    const firstId = workflowAgentTaskId('first', 'native-instance');
    const secondId = workflowAgentTaskId('second', 'native-instance');
    expect(useTaskStore.getState().getTaskById(firstId)?.workflow_execution?.interactionRequired).toBe(false);
    expect(useTaskStore.getState().getTaskById(secondId)?.workflow_execution?.interactionRequired).toBe(true);
    expect(useTaskStore.getState().getTaskById(workflowAgentTaskId('second', 'other-instance'))).toBeDefined();
    expect(attention).not.toHaveBeenCalled();
    expect(host.querySelector('[data-operate-section="attention"] [data-operate-open-thread]')).not.toBeNull();
    expect(calls.filter(call => call === 'discovery')).toHaveLength(3);

    const secondRun = runRows()[1];
    await act(async () => runTitle(secondRun).click());
    expect(useOperateInboxStore.getState().conversation).toMatchObject({ scope: second.scope, conversationId: scope.conversationId });
    await unfold(secondRun);
    // The thread and its request stay together in the center.
    await act(async () => threadsOf(secondRun).click());
    expect(useAppStore.getState().selectedTaskId).toBeNull();
    expect(useOperateInboxStore.getState().conversation).toMatchObject({ scope: second.scope, instanceId: 'native-instance', requestId: human.id });
    expect(host.querySelector('[role="region"][aria-label="Agent instance"] [data-chat-conversation-header] h1')?.textContent).toBe('worker');
    openWorkflowRun030(null);
    // Its conversation remains reachable from the row menu.
    await act(async () => { threadsOf(secondRun).parentElement!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    const openThread = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find(item => item.textContent === i18n.t('agsdl.inbox.menu.openThread', { ns: 'agsdl' }))!;
    await act(async () => openThread.click());
    expect(useAppStore.getState().selectedTaskId).toBeNull();
    expect(host.querySelector('[role="region"][aria-label="Agent instance"] [data-chat-conversation-header] h1')?.textContent).toBe('worker');

    failSecond = true;
    await tick();
    expect(host.querySelector('nav [role=alert]')).not.toBeNull();
    expect(useTaskStore.getState().getTaskById(secondId)?.workflow_execution?.stale).toBe(true);
    expect(useTaskStore.getState().getTaskById(firstId)?.workflow_execution?.stale).toBeUndefined();
    expect(timers.size).toBe(1);
    const pendingTimer = timers.keys().next().value!;
    await act(async () => useAppStore.setState({ mode: 'Chat' }));
    expect(clearSpy).toHaveBeenCalledWith(pendingTimer);
  } finally {
    stop();
    await useTaskStore.getState().drainAppSync();
    scheduleSpy.mockRestore();
    clearSpy.mockRestore();
    list.mockRestore();
    attention.mockRestore();
    removeTauriRuntimeMock();
  }
});

it('terminates only after confirmation and shows the native terminal status', async () => {
  const base = inspectionFixture030();
  const active = { ...base, state: { ...base.state, stopping: false }, inbox: {
    startedAtMs: 100, finishedAtMs: null, opened: false, stoppedByUser: false, failedInstanceIds: [], threads: [],
  } };
  const access = monitorFixture030(active);
  const owner = active.capture.source.owner;
  configureWorkflowRunAccess030(() => ({ access }));
  getWorkflowRunAccess030({ owner, conversationId: 'design-conversation' });
  useAppStore.setState({ standaloneProjects: [{ id: owner.projectId, name: 'Project' } as typeof originalApp.standaloneProjects[number]], projectGroups: [] });
  const calls: unknown[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command !== 'execution_stop') throw new Error(`Unexpected command ${command}`);
    calls.push(input);
    const ended = { ...active,
      state: { ...active.state, verdict: 'cancelled' as const, physicalPending: '0' },
      inbox: { ...active.inbox, stoppedByUser: true, finishedAtMs: 200 },
    };
    access.onRun = async () => access.publish(monitorFixture030(ended).snapshot);
    return { kind: 'confirmed', requestId: 'stop-receipt' };
  });
  try {
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<OperateNavigator />));
    const t = (key: string) => i18n.t(`agsdl.inbox.${key}`, { ns: 'agsdl' });
    const findButton = (within: ParentNode, selector: string, text: string) =>
      [...within.querySelectorAll<HTMLElement>(selector)].find(item => item.textContent === text)!;
    await act(async () => host.querySelector<HTMLButtonElement>('[data-operate-run] button[aria-haspopup="menu"]')!.click());
    await act(async () => findButton(document, '[role="menuitem"]', t('menu.terminate')).click());
    expect(calls).toEqual([]);
    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => findButton(dialog, 'button', t('terminateDialog.confirm')).click());
    expect(calls).toEqual([{ request: { systemStartId: active.state.scope.systemStartId,
      requestId: `operate-stop:${active.state.scope.snapshotId}`, activationId: null } }]);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-operate-section="finished"] h3 button')!.click());
    expect(host.textContent).toContain(i18n.t('agsdl.inbox.status.terminated', { ns: 'agsdl' }));
  } finally {
    removeTauriRuntimeMock();
  }
});

it('acknowledges a completed run when its graph is opened', async () => {
  const base = inspectionFixture030();
  const finished = { ...base, state: { ...base.state, verdict: 'succeeded' as const, physicalPending: '0' },
    inbox: { startedAtMs: 100, finishedAtMs: 200, opened: false, stoppedByUser: false, failedInstanceIds: [], threads: [] } };
  const access = monitorFixture030(finished);
  const conversationId = 'design-conversation';
  const bundle = { access };
  configureWorkflowRunAccess030(() => bundle);
  getWorkflowRunAccess030({ owner: finished.state.scope.source.owner, conversationId });
  const calls: unknown[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command !== 'execution_update_operate_inbox') throw new Error(`Unexpected command ${command}`);
    calls.push(input);
    access.onRun = async () => access.publish(monitorFixture030({ ...finished,
      inbox: { ...finished.inbox, opened: true } }).snapshot);
  });
  try {
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<OperateNavigator />));
    expect(calls).toEqual([]);
    await act(async () => root!.render(<><OperateNavigator />
      <WorkflowRunView030 bundle={bundle} target={{ scope: finished.state.scope, conversationId }} />
    </>));
    expect(calls).toEqual([{ systemStartId: finished.state.scope.systemStartId, snapshotId: finished.state.scope.snapshotId,
      action: { kind: 'markOpened' } }]);
  } finally {
    removeTauriRuntimeMock();
  }
});

it('loads archive run threads from an empty registry without opening the graph', async () => {
  const fixture = await nativeAgentRunFixture030('archive-run', 'running');
  const owner = { projectId: ARCHIVE_RUN_PROJECT, planId: 'design-conversation', branch: 'versions' };
  fixture.capture.source.owner = owner;
  const { transport, calls, scope } = nativeTransportFor030(fixture);
  const access = createRunInspectionAccess030(scope, transport);
  expect(access.getSnapshot().runs).toEqual({});
  expect(workflowRunAccessSnapshot030()).toEqual([]);
  configureWorkflowRunAccess030(() => ({ access }));
  useAppStore.setState({ standaloneProjects: [], projectGroups: [] });
  installTauriRuntimeMock(async command => {
    if (command === 'architect_launch_run_systems') return [{
      owner, systemLabel: 'Archive system', systemStartId: fixture.scope.systemStartId,
      version: { blueprintId: owner.planId, number: 1 }, runName: 'Morning run',
    }];
    if (command === 'architect_execution_hidden_agents') return [];
    throw new Error('Unexpected command ' + command);
  });
  try {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const catalogueLoaded = new Promise<void>(resolve => {
      const unsubscribe = access.subscribe(() => {
        const snapshot = access.getSnapshot();
        if (snapshot.history.kind === 'ready' || snapshot.history.kind === 'error') {
          unsubscribe();
          resolve();
        }
      });
    });
    await act(async () => root!.render(<OperateNavigator />));
    await act(async () => { await catalogueLoaded; });
    expect(calls).toContain('runtime');
    expect(host.textContent).toContain('Archive system');
    expect(host.textContent).toContain('Morning run');
    const [row] = runRows();
    expect(row.closest('[data-operate-section="active"]')).not.toBeNull();
    await unfold(row);
    const thread = threadsOf(row);
    expect(thread.textContent).toContain('worker');
    expect(workflowRunTargetSnapshot030()).toBeNull();
    await act(async () => thread.click());
    expect(useOperateInboxStore.getState().conversation).toMatchObject({
      scope: { systemStartId: 'archive-run', source: { owner } },
      conversationId: owner.planId,
      instanceId: 'native-instance',
    });
  } finally {
    removeTauriRuntimeMock();
  }
});

it('shows the interactive Operate sections for the seeded demo', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  installTauriRuntimeMock(invoke);
  configureProductionWorkflowRunAccess030();
  try {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<><OperateNavigator /><OperateCenter /></>));
    await act(async () => { await refreshArchiveRunAccess({ poll: true }); });
    for (const [section, label] of [
      ['attention', 'Portail client 2.4'], ['active', 'Portail client 2.5'],
      ['snoozed', 'Lancement mobile'], ['finished', 'Catalogue accessoires'], ['scheduled', 'Contrôle du catalogue'],
    ]) {
      const row = host.querySelector(`[data-operate-section="${section}"]`)!;
      const toggle = row.querySelector<HTMLButtonElement>('h3 button[aria-expanded="false"]');
      if (toggle) await act(async () => toggle.click());
      expect(row.textContent).toContain(label);
    }
    // The card shows the execution name and retains the approval step in its tooltip.
    const approval = [...host.querySelectorAll<HTMLElement>('[data-operate-section="attention"] [data-operate-row]')]
      .find(row => row.querySelector('[data-operate-title]')?.textContent === 'Portail client 2.4')!;
    const openApproval = approval.querySelector<HTMLButtonElement>('[data-operate-open-thread]')!;
    expect(openApproval.title).toContain('Valider le bilan');
    expect(openApproval.getAttribute('aria-label')).toBe(`${i18n.t('agsdl.inbox.action.review', { ns: 'agsdl' })} · Portail client 2.4 · Valider le bilan`);
    await act(async () => openApproval.click());
    expect(useOperateInboxStore.getState().conversation).toMatchObject({
      scope: { systemStartId: 'demo-run-portal-approval' }, requestId: 'request-portal-approval',
    });
    expect(host.querySelector('[data-human-request="request-portal-approval"]')).not.toBeNull();
    const approvalFooter = host.querySelector('[data-tour-id="chat-footer"]')!;
    const approve = [...approvalFooter.querySelectorAll('button')].find(button => button.textContent === 'approuver')!;
    expect(approve).toBeDefined();
    expect(host.querySelector('[data-human-request="request-portal-approval"] button')).toBeNull();
    expect(approvalFooter.querySelector<HTMLButtonElement>('[data-tour-id="chat-send-button"]')?.disabled).toBe(true);
    await act(async () => approve.click());
    expect(approve.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[data-human-request="request-portal-approval"] [data-chat-message-role="user"]')).toBeNull();
    await act(async () => approvalFooter.querySelector<HTMLButtonElement>('[data-tour-id="chat-send-button"]')!.click());
    expect(host.querySelector('[data-human-request="request-portal-approval"] [data-chat-message-role="user"]')?.textContent).toBe('approuver');
    const question = [...host.querySelectorAll<HTMLButtonElement>('[data-operate-open-thread]')]
      .find(button => button.getAttribute('aria-label')?.endsWith('Portail client 2.5 · Relire les textes'))!;
    await act(async () => question.click());
    const portalAccess = workflowRunAccessSnapshot030().find(entry => entry.scope.owner.planId === 'portal-review')!.access;
    await act(async () => { await Promise.all([portalAccess.refreshHistory(), portalAccess.refreshRun('demo-run-portal-running')]); });
    expect(host.querySelector('[data-human-request="request-portal-approval"]')).toBeNull();
    const transcript = host.querySelector('[data-tour-id="chat-transcript"]')!;
    expect(transcript.textContent).toContain('Relis les textes de navigation');
    expect(host.textContent).toContain('Quel nom affiche-t-on dans le menu');
    expect(host.textContent).not.toContain('Le parcours de connexion avec un code temporaire');
    expect(workflowRunTargetSnapshot030()).toBeNull();
    const composer = host.querySelector<HTMLTextAreaElement>('[data-tour-id="chat-footer"] [data-tour-id="chat-composer"] textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, 'Espace Client');
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = host.querySelector<HTMLButtonElement>('[data-tour-id="chat-composer"] button[type="submit"]')!;
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    await act(async () => { await portalAccess.refreshRun('demo-run-portal-running'); });
    expect([...transcript.querySelectorAll('[data-chat-message-role="user"]')].map(node => node.textContent))
      .toContain('Espace Client');
    expect(host.querySelector<HTMLButtonElement>('[data-tour-id="chat-send-button"]')?.disabled).toBe(true);
  } finally {
    removeTauriRuntimeMock();
  }
});
