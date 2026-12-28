import { afterEach, expect, it, spyOn } from 'bun:test';
import { act, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { configureWorkflowRunAccess030, getWorkflowRunAccess030, openWorkflowRun030, subscribeWorkflowRunTarget030, workflowRunAccessSnapshot030, workflowRunTargetSnapshot030 } from '../../services/workflowRunAccess';
import { operateRunKey, type OperateRunInput } from '../../services/operateInboxModel';
import { humanFixture030, inspectionFixture030, monitorFixture030, ready } from '../../services/agsdl/runInspection030.testSupport';
import { nativeAgentRunFixture030, nativeTransportFor030 } from '../../services/agsdl/runAccess030.testSupport';
import { ARCHIVE_RUN_PROJECT } from '../../services/ipc/architectLaunch';
import { createReadOnlyHumanRequestClient030 } from '../../services/agsdl/humanReadAccess030';
import { memoryDraftStorage030, resolutionFixture030 } from '../agsdl/HumanRequests030.test-fixtures';
import { createRunInspectionAccess030 } from '../../services/agsdl/runAccess030';
import { WorkflowAttentionNotifications } from '../notifications/WorkflowAttentionNotifications';
import { notify } from '../ui/toastService';
import i18n from '../../i18n';
import { WorkflowRunView030 } from '../agsdl/WorkflowRunView030';
import { WorkflowConversation030 } from '../agsdl/WorkflowConversation030';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import type { RunHumanRequest030 } from '../../types/agsdlRunUi030';
import { useAppStore } from '../../stores/useAppStore';
import { macroServerContract as contract } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import inventory from '../../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-read-runs.json';
import answered from '../../../contracts/macro-pilot/v2/macro-server/fixtures/control/valid/response-question-answer.json';
import { createOperateServerInboxStore } from '../../stores/operateServerInboxStore';
import { inventoryResult, serverExample, observed } from '../../services/operateServerInbox.testSupport';
import { localDailyTiming, type DailyTiming } from '../../services/operateSchedules';
import type { ServerActions } from './OperateServerRow';
import OperateNavigator from './OperateNavigator';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import OperateRunPanel from './OperateRunPanel';
import { useArchitectLibraryStore } from '../../stores/useArchitectLibraryStore';
import { useViewFilterStore } from '../../stores/useViewFilterStore';

function SelectedRunPanel() {
  const target = useSyncExternalStore(subscribeWorkflowRunTarget030, workflowRunTargetSnapshot030);
  return target && <OperateRunPanel target={target} />;
}

let root: Root | undefined;
let host: HTMLDivElement;
// Each visible agent opens its own conversation from the flat list.
const threadButtons = () => [...host.querySelectorAll<HTMLButtonElement>('nav [data-operate-open-thread]')];
async function confirmDeparture(action: 'daily' | 'launchNow') {
  const label = i18n.t(`agsdl.inbox.server.${action}`, { ns: 'agsdl' });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain(i18n.t('agsdl.inbox.server.consent.warning', { ns: 'agsdl' }));
  const button = [...dialog.querySelectorAll('button')].find(item => item.textContent === label)!;
  await act(async () => button.click());
}
const originalApp = useAppStore.getState();
const originalInbox = useOperateInboxStore.getState();
afterEach(() => {
  act(() => root?.unmount()); host?.remove();
  window.localStorage.clear();
  configureWorkflowRunAccess030(undefined);
  openWorkflowRun030(null);
  useArchitectLibraryStore.setState({ projects: { status: 'idle' } });
  useAppStore.setState(originalApp);
  useOperateInboxStore.setState(originalInbox);
});

it('discovers two runs and a later human request while Operate stays mounted', async () => {
  const first = await nativeAgentRunFixture030('first', 'running');
  const second = await nativeAgentRunFixture030('second', 'running');
  const { transport, calls, scope } = nativeTransportFor030(first, second);
  let runs: (typeof first)[] = [];
  let requested = false;
  let failSecond = false;
  let failedReads = 0;
  transport.listExecutionRuns030 = async () => {
    calls.push('discovery');
    return { runs: runs.map(run => run.summary), nextCursor: null };
  };
  const readIntents = transport.readExecutionIntentsVersioned;
  transport.readExecutionIntentsVersioned = request => runs.length ? readIntents(request) : Promise.resolve([]);
  const readProjection = transport.readExecutionRuntimeProjection030;
  transport.readExecutionRuntimeProjection030 = (request, page) => {
    if (failSecond && request.systemStartId === second.scope.systemStartId) {
      failedReads++;
      throw new Error('Projection offline');
    }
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
    humanClientForRun: run => createReadOnlyHumanRequestClient030(run.state.scope, memoryDraftStorage030(), transport),
  }));
  let scopeReads = 0;
  installTauriRuntimeMock(async command => {
    if (command === 'execution_list_project_scopes030') {
      scopeReads += 1;
      return [{ owner: scope.owner, conversationId: scope.conversationId }];
    }
    if (command === 'architect_launch_run_systems' || command === 'architect_execution_hidden_agents') return [];
    throw new Error('Unexpected command ' + command);
  });
  // The column re-reads its runs every five seconds while it stays mounted.
  let poll: (() => void) | undefined;
  const repeat = globalThis.setInterval;
  const repeatSpy = spyOn(globalThis, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    // The chat also polls every five seconds. Let it own and clear its
    // real timer so closing it cannot replace the mounted inbox callback.
    if (poll || delay !== 5000 || typeof callback !== 'function') return repeat(callback, delay, ...args);
    poll = () => callback(...args);
    return 0;
  }) as typeof setInterval);
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  // One refresh reads the runs through several asynchronous steps. Wait for its
  // result instead of a fixed delay, without triggering another refresh.
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 5_000;
    do await settle(); while (!done() && Date.now() < deadline);
  };
  const refreshUntil = (done: () => boolean) => act(async () => { poll!(); await until(done); });
  useAppStore.setState({ mode: 'Implement' });
  const attention = spyOn(notify, 'actionRequired').mockReturnValue('synthetic-attention');
  try {
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => {
      root!.render(<><OperateNavigator /><SelectedRunPanel /><WorkflowAttentionNotifications /></>);
    });
    await act(() => until(() => workflowRunAccessSnapshot030().length === 1));
    expect(threadButtons()).toHaveLength(0);
    expect(workflowRunAccessSnapshot030()).toHaveLength(1);
    runs = [first];
    await refreshUntil(() => threadButtons().length === 1);
    expect(threadButtons()).toHaveLength(1);
    const registry = workflowRunAccessSnapshot030();

    runs.push(second);
    await refreshUntil(() => threadButtons().length === 2);
    expect(workflowRunAccessSnapshot030()).toBe(registry);
    expect(threadButtons()).toHaveLength(2);

    requested = true;
    second.summary.revision = second.runtime.revision = '9007199254740994';
    const instance = second.runtime.items.find(item => item.kind === 'instance')!;
    if (instance.kind !== 'instance') throw new Error('Missing native instance');
    second.runtime.items.splice(1, 0, { kind: 'instance', value: {
      ...instance.value, id: 'other-instance', currentActivationId: null, discarded: true,
    } });
    second.runtime.total = '3';
    await refreshUntil(() => useOperateInboxStore.getState().runs[1]?.threads.some(thread => thread.requests.length > 0));
    expect(useOperateInboxStore.getState().runs.map(run => run.threads.some(thread => thread.requests.length > 0))).toEqual([false, true]);
    expect(attention).not.toHaveBeenCalled();
    expect(threadButtons().some(button => button.title.includes('second'))).toBe(true);
    // Scopes of earlier projects are read once; only their runs are refreshed.
    expect(scopeReads).toBe(1);

    const beforeSelection = threadButtons().map(button => button.title).sort();
    const secondThread = threadButtons().find(button => button.title.includes('second') && button.title.includes('prepare'))!;
    expect(secondThread).toBeDefined();
    const access = registry[0].access;
    const projectionOrder = () => {
      const read = access.getSnapshot().runs[second.scope.systemStartId];
      return read?.kind === 'ready' ? read.value.observation?.order ?? 0 : 0;
    };
    const beforeOpen = projectionOrder();
    await act(async () => secondThread.click());
    // Complete the chat read before the outage. Only the mounted inbox
    // can discover the failure once the chat has closed.
    await act(() => until(() => projectionOrder() > beforeOpen));
    expect(projectionOrder()).toBeGreaterThan(beforeOpen);
    expect(workflowRunTargetSnapshot030()).toMatchObject({ scope: second.scope, instanceId: 'native-instance', requestId: human.id });
    expect(threadButtons().map(button => button.title).sort()).toEqual(beforeSelection);
    const request = host.querySelector('[data-human-request="human-second"]');
    expect(request).not.toBeNull();
    expect(request?.closest('[role="dialog"]')).toBeNull();
    expect(request?.closest('[data-chat-conversation-panel]')).not.toBeNull();
    expect(secondThread.getAttribute('aria-current')).toBe('page');
    const close = host.querySelector<HTMLButtonElement>(`[aria-label="${i18n.t('common.close', 'Close')}"]`)!;
    await act(async () => close.click());
    expect(workflowRunTargetSnapshot030()).toBeNull();
    expect(host.querySelector('[data-human-request="human-second"]')).toBeNull();
    expect(threadButtons().map(button => button.title).sort()).toEqual(beforeSelection);

    failSecond = true;
    await refreshUntil(() => useOperateInboxStore.getState().readFailed);
    expect(failedReads).toBe(1);
    expect(host.querySelector('nav [role=alert]')).not.toBeNull();
    expect(threadButtons().map(button => button.title).sort()).toEqual(beforeSelection);
  } finally {
    repeatSpy.mockRestore();
    attention.mockRestore();
    removeTauriRuntimeMock();
  }
});

it('opens only a single pending decision from a finished thread and keeps filtering out of the result', async () => {
  const fixture = inspectionFixture030();
  const decision: RunHumanRequest030 = { ...humanFixture030(fixture), content: {
    kind: 'flowChoice', title: 'Review the report', description: '', messageJson: '{}', choices: ['approve', 'reject'],
  } };
  const run = { ...fixture, state: { ...fixture.state, stopping: false, humans: ready([decision]) } };
  const access = monitorFixture030(run);
  const scope = run.state.scope;
  const entry: OperateRunInput = {
    scope, location: { kind: 'local' }, systemLabel: 'Portal', status: 'active', stale: false,
    threads: [{ instanceId: 'conversation', agentId: 'worker', agentLabel: 'Reviewer', requests: [], idle: 'done' }],
    unlinkedRequests: [decision],
  };
  const filter = { runKey: operateRunKey(entry), systemId: scope.source.owner.planId };
  useOperateInboxStore.setState({ runs: [entry], filter });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const find = (label: string) => [...host.querySelectorAll('button')].find(button => button.textContent === label);
  await act(async () => root!.render(<WorkflowRunView030 bundle={{ access }} target={{ scope, instanceId: 'conversation' }}
    surface="chat" initialInstanceId="conversation" />));
  await act(async () => useOperateInboxStore.setState({ runs: [{ ...entry, unlinkedRequests: [decision, { ...decision, id: 'alternative' }] }] }));
  expect(find('Review the report')).toBeUndefined();
  await act(async () => useOperateInboxStore.setState({ runs: [entry] }));
  await act(async () => find('Review the report')!.click());
  expect(workflowRunTargetSnapshot030()).toMatchObject({ scope, requestId: decision.id });
  expect(workflowRunTargetSnapshot030()?.instanceId).toBeUndefined();
  expect(access.getSnapshot().runs[scope.systemStartId]).toMatchObject({ value: { state: { humans: { value: [{ state: { kind: 'open' } }] } } } });
  const finished = { ...run, state: { ...run.state, humans: ready([]), verdict: 'succeeded' as const } };
  await act(async () => {
    access.publish(monitorFixture030(finished).snapshot);
    useOperateInboxStore.setState({ runs: [{ ...entry, status: 'succeeded', unlinkedRequests: [] }] });
    root!.render(<WorkflowRunView030 bundle={{ access }} target={{ scope }} surface="chat" />);
  });
  const allRuns = i18n.t('agsdl.inbox.allRuns', { ns: 'agsdl' });
  expect(useOperateInboxStore.getState().filter).toEqual(filter);
  expect(find(allRuns)).toBeUndefined();
});

it('shows resumed work after the selected run-level request is resolved', async () => {
  const fixture = inspectionFixture030();
  const decision = humanFixture030(fixture);
  const run = { ...fixture, state: { ...fixture.state, stopping: false,
    instances: [{ ...fixture.state.instances[0], currentActivationId: 'activation-1' }], humans: ready([decision]) } };
  const access = monitorFixture030(run);
  const scope = run.state.scope;
  const entry: OperateRunInput = { scope, location: { kind: 'local' }, systemLabel: 'Portal', status: 'active', stale: false,
    threads: [{ instanceId: 'conversation', agentId: 'worker', agentLabel: 'Reviewer', requests: [] }],
    unlinkedRequests: [decision] };
  useAppStore.setState({ isLeftPanelOpen: true });
  useOperateInboxStore.setState({ runs: [entry] });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const render = (value: typeof run) => <WorkflowConversation030 access={access} run={value} target={{ scope, requestId: decision.id }}
    local stale={false} refresh={() => {}} openInstance={() => {}} openAgent={() => {}} renderHumans={() => null} />;
  await act(async () => root!.render(render(run)));
  const running = i18n.t('agsdl.run030.phase.running', { ns: 'agsdl' });
  expect(host.textContent).not.toContain(running);
  await act(async () => useOperateInboxStore.setState({ runs: [{ ...entry, unlinkedRequests: [] }] }));
  expect(host.textContent).not.toContain(running);
  await act(async () => {
    root!.render(render({ ...run, state: { ...run.state, humans: ready([{ ...decision, state: {
      kind: 'consumed', receiptId: 'receipt', resolutionReceiptId: 'resolution', resolution: resolutionFixture030(),
    } }]) } }));
  });
  expect(host.textContent).toContain(running);
  expect(host.textContent).toContain('Reviewer');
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
    await act(async () => host.querySelector<HTMLButtonElement>('[data-tour-id="implement-task-filters"]')!.click());
    const runFilter = host.querySelector<HTMLSelectElement>('select[data-operate-run-filter]')!;
    expect(runFilter.options.length).toBeGreaterThan(1);
    await act(async () => {
      runFilter.value = runFilter.options[1].value;
      runFilter.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-operate-run] button[aria-haspopup="menu"]')!.click());
    await act(async () => findButton(document, '[role="menuitem"]', t('menu.terminate')).click());
    expect(calls).toEqual([]);
    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => findButton(dialog, 'button', t('terminateDialog.confirm')).click());
    expect(calls).toEqual([{ request: { systemStartId: active.state.scope.systemStartId,
      requestId: `operate-stop:${active.state.scope.snapshotId}`, activationId: null } }]);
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
  installTauriRuntimeMock(async command => {
    if (command === 'architect_launch_run_systems') return [{
      owner, systemLabel: 'Archive system', systemStartId: fixture.scope.systemStartId,
      version: { blueprintId: owner.planId, number: 1 }, runName: 'Morning run',
      projectId: 'operations', projectName: 'Operations',
    }];
    if (command === 'architect_list_projects') return [{ id: 'operations', name: 'Operations' }, { id: 'studio', name: 'Studio' }];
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
    expect(host.textContent).toContain('Morning run');
    const thread = threadButtons().find(button => button.textContent?.includes('prepare'))!;
    expect(thread).toBeDefined();
    expect(thread.title).toContain('worker');
    expect(thread.title).toContain('Archive system');
    expect(thread.title).toContain('Operations');
    // The filter lists the library projects, and the run is in its blueprint's.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-tour-id="implement-task-filters"]')!.click());
    const pick = async (name: string) => {
      await act(async () => host.querySelector<HTMLButtonElement>('[data-tour-id="implement-project-filter"]')!.click());
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.includes(name))!;
      await act(async () => option.click());
    };
    await pick('Studio');
    expect(threadButtons()).toHaveLength(0);
    await pick('Operations');
    expect(threadButtons()).toHaveLength(1);
    act(() => useViewFilterStore.getState().resetImplementFilters());
    expect(workflowRunTargetSnapshot030()).toBeNull();
    await act(async () => threadButtons()[0].click());
    expect(workflowRunTargetSnapshot030()).toMatchObject({
      scope: { systemStartId: 'archive-run', source: { owner } },
      conversationId: owner.planId,
      instanceId: 'native-instance',
    });
  } finally {
    removeTauriRuntimeMock();
  }
});

it('schedules at local wall time and checks an uncertain receipt without submitting again', async () => {
  installTauriRuntimeMock(async command => command === 'architect_list_projects' ? [] : undefined);
  const clock = spyOn(Date, 'now').mockReturnValue(observed);
  const { inbox } = createOperateServerInboxStore();
  const snapshot = serverExample();
  const read = snapshot.reads[0];
  const item = read.snapshot.deployments[0];
  const confirmed = { scheduleId: 'schedule', nextAtMs: observed + 3600000, timeZone: 'Europe/Paris' };
  const publish = () => inbox.setState(structuredClone(snapshot));
  const calls: string[] = [];
  let requested: DailyTiming | undefined;
  read.instanceCanLaunch = false;
  read.relayCanRevoke = false;
  const stream: ServerActions = {
    async revoke() { throw new Error('unexpected revocation'); },
    async receipt() { throw new Error('unexpected revocation receipt'); },
    async launch() { throw new Error('unexpected launch'); },
    async launchReceipt() { throw new Error('unexpected launch receipt'); },
    async createDaily(row, timing) {
      calls.push(row.deploymentId);
      requested = timing;
      item.schedulePending = true;
      publish();
      return undefined;
    },
    async scheduleReceipt(row) {
      calls.push('receipt:' + row.deploymentId);
      item.schedulePending = false;
      item.schedule = confirmed;
      publish();
      return confirmed;
    },
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const row = () => host.querySelector<HTMLElement>('[data-operate-server="deployment"]');
  const button = () => row()?.querySelector('button');
  try {
    await act(async () => root!.render(<OperateNavigator />));
    expect(row()).toBeNull();
    publish();
    await act(async () => root!.render(<OperateNavigator server={{ inbox, stream }} />));
    const input = row()!.querySelector('input')!;
    expect(input.value).toBe('08:00');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '13:45');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button()!.click());
    expect(calls).toEqual([]);
    await confirmDeparture('daily');
    expect(calls).toEqual([item.deployment_id]);
    expect(requested).toEqual(localDailyTiming(13, 45, observed));
    expect(row()?.querySelector('input')).toBeNull();
    expect(row()?.textContent).not.toContain('Europe/Paris');
    expect(button()?.textContent).toBe(i18n.t('agsdl.inbox.server.checkReceipt', { ns: 'agsdl' }));
    await act(async () => button()!.click());
    expect(calls).toEqual([item.deployment_id, 'receipt:' + item.deployment_id]);
    expect(row()?.textContent).toContain(new Date(confirmed.nextAtMs).toLocaleString(i18n.resolvedLanguage, { timeZone: confirmed.timeZone }));
    expect(button()).toBeNull();
    await act(async () => inbox.setState({ current: [], reads: [] }));
    expect(row()).toBeNull();
  } finally {
    clock.mockRestore();
    removeTauriRuntimeMock();
  }
});

it('offers only a receipt check while a manual launch is uncertain and focuses a visible server run', async () => {
  installTauriRuntimeMock(async command => command === 'architect_list_projects' ? [] : undefined);
  const clock = spyOn(Date, 'now').mockReturnValue(observed);
  const { inbox } = createOperateServerInboxStore();
  const snapshot = serverExample();
  const read = snapshot.reads[0];
  read.instanceCanSchedule = false;
  const item = read.snapshot.deployments[0];
  const publish = () => inbox.setState(structuredClone(snapshot));
  const calls: string[] = [];
  read.relayCanRevoke = false;
  const stream: ServerActions = {
    async revoke() { throw new Error('unexpected revocation'); },
    async receipt() { throw new Error('unexpected revocation receipt'); },
    async createDaily() { throw new Error('unexpected schedule'); },
    async scheduleReceipt() { throw new Error('unexpected schedule receipt'); },
    async launch() {
      calls.push('launch');
      item.launch = { operationId: 'operation', state: 'uncertain', unresolved: true };
      publish();
      return false;
    },
    async launchReceipt() {
      calls.push('read');
      item.launch = { operationId: 'operation', state: 'applied', unresolved: false, runId: 'two' };
      publish();
      return true;
    },
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-operate-server="deployment"] button'));
  try {
    publish();
    await act(async () => root!.render(<OperateNavigator server={{ inbox, stream }} />));
    expect(buttons()).toHaveLength(1);
    await act(async () => buttons()[0].click());
    expect(calls).toEqual([]);
    await confirmDeparture('launchNow');
    expect(buttons().map(b => b.textContent)).toEqual([i18n.t('agsdl.inbox.server.launchReceipt', { ns: 'agsdl' })]);
    await act(async () => buttons()[0].click());
    expect(calls).toEqual(['launch', 'read']);
    await act(async () => buttons().find(b => b.textContent === 'two')!.click());
    expect(document.activeElement?.getAttribute('data-operate-server')).toBe('run');
    read.snapshot.rights.permissions = ['deployments.read'];
    await act(async () => publish());
    expect(buttons()).toHaveLength(0);
  } finally {
    clock.mockRestore();
    removeTauriRuntimeMock();
  }
});

it('shows translated missing titles and one partial history notice until a complete server read replaces it', async () => {
  installTauriRuntimeMock(async command => command === 'architect_list_projects' ? [] : undefined);
  const { inbox, connect } = createOperateServerInboxStore(() => observed, null);
  const { current: [binding], reads: [{ snapshot }] } = serverExample();
  snapshot.runsTruncated = true;
  for (const request of snapshot.runs[1].requests) request.title = null;
  const stream = connect({ binding, async syncRevocations() {}, async read() { return structuredClone(snapshot); } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  try {
    await stream.refresh();
    await act(async () => root!.render(<OperateNavigator server={{ inbox, stream }} />));
    const notice = i18n.t('agsdl.inbox.server.partialHistory', { ns: 'agsdl' });
    expect(host.textContent?.split(notice)).toHaveLength(2);
    for (const kind of ['question', 'approval']) {
      expect(host.textContent).toContain(i18n.t(`agsdl.inbox.untitled.${kind}`, { ns: 'agsdl' }));
    }
    snapshot.runsTruncated = false;
    await act(async () => { await stream.refresh(); });
    expect(host.textContent).not.toContain(notice);
  } finally {
    removeTauriRuntimeMock();
  }
});

it('shows a personal MCP question on refresh and sends one answer to its run and thread', async () => {
  installTauriRuntimeMock(async command => command === 'architect_list_projects' ? [] : undefined);
  const response = structuredClone(inventory);
  const { rights, runs, observed_at } = response.result;
  rights.permissions.push('decisions.respond');
  const binding = { ...serverExample().current[0], generation: rights.generation };
  const [question] = runs[0].requests;
  runs[0].requests = [];
  const now = Date.parse(observed_at);
  const clock = spyOn(Date, 'now').mockReturnValue(now);
  const { connect, inbox } = createOperateServerInboxStore(() => now, null);
  const answers: Wire[] = [];
  const stream = connect({
    binding, async syncRevocations() {},
    mandates: {
      contract, usage: 'personal', permissions: rights.permissions, isCurrent: () => true,
      capabilities: ['macro-server-inventory-1', 'macro-server-decisions-1', 'macro-server-receipts-1'],
      async relay() { throw new Error('Unexpected relay request'); },
      async sealed(request) {
        if (request.operation === 'inventory.read') return { ...response, result: inventoryResult(request, response.result), request_id: request.request_id };
        answers.push(request);
        const reply = structuredClone(answered);
        reply.request_id = request.request_id;
        reply.result.receipt.operation_id = request.body.operation_id;
        reply.result.receipt.parameters_sha256 = contract.parametersDigest(request);
        return reply;
      },
    },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const row = () => host.querySelector<HTMLElement>('[data-operate-server="request"]');
  try {
    await stream.refresh();
    await act(async () => root!.render(<OperateNavigator server={{ inbox, stream }} />));
    expect(row()).toBeNull();
    runs[0].requests = [{ ...question, title: 'Quel jour ?' }];
    await act(async () => { expect(await stream.refresh()).toBe(true); });
    expect(row()?.textContent).toContain('Quel jour ?');
    const input = row()!.querySelector('input')!;
    const send = [...row()!.querySelectorAll('button')].find(button =>
      button.textContent === i18n.t('agsdl.inbox.server.control.send', { ns: 'agsdl' }))!;
    expect(send.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Lundi');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => send.click());
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ operation: 'question.answer', body: {
      run_id: runs[0].run_id, thread_id: question.thread_id, request_id: question.request_id,
      answer: { kind: 'text', text: 'Lundi' },
    } });
    expect(contract.validateMessage(answers[0]).valid).toBe(true);
    expect(row()?.textContent).toContain(i18n.t('agsdl.inbox.server.control.answered', { ns: 'agsdl' }));
    runs[0].requests = [];
    await act(async () => { await stream.refresh(); });
    expect(row()).toBeNull();
    expect(answers).toHaveLength(1);
  } finally {
    clock.mockRestore();
    removeTauriRuntimeMock();
  }
});

it('shows dated server departures, focuses the actual blocker and hides history without run access', async () => {
  installTauriRuntimeMock(async command => command === 'architect_list_projects' ? [] : undefined);
  const { inbox, connect } = createOperateServerInboxStore(() => observed, null);
  const snapshot = serverExample();
  const { deployments, rights } = snapshot.reads[0].snapshot;
  deployments[0].departureHistory = [
    { firstDueAtMs: observed, dueAtMs: observed, reason: 'deployment_busy', blockingRunId: 'two' },
    { firstDueAtMs: observed - 2 * 86400000, dueAtMs: observed - 86400000, reason: 'schedule_missed' },
  ];
  const stream = connect({ binding: snapshot.current[0], async syncRevocations() {},
    async read() { return structuredClone(snapshot.reads[0].snapshot); } });
  await stream.refresh();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  try {
    await act(async () => root!.render(<OperateNavigator server={{ inbox, stream }} />));
    const details = host.querySelector<HTMLDetailsElement>('[data-operate-server="deployment"] details')!;
    details.open = true;
    expect(details.querySelectorAll('time')).toHaveLength(3);
    expect(details.querySelector('time')?.dateTime).toBe(new Date(observed).toISOString());
    expect(details.textContent).toContain(i18n.t('agsdl.inbox.server.departures.schedule_missed', { ns: 'agsdl' }));
    expect(details.querySelector('button')?.textContent).toContain('Review');
    await act(async () => details.querySelector('button')!.click());
    expect(document.activeElement?.getAttribute('data-operate-server')).toBe('run');
    rights.permissions = ['deployments.read'];
    await act(async () => { await stream.refresh(); });
    expect(host.querySelector('[data-operate-server="deployment"] details')).toBeNull();
  } finally {
    removeTauriRuntimeMock();
  }
});
