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
