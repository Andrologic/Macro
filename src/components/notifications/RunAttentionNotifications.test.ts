import { afterEach, expect, it, spyOn } from 'bun:test';
import type { TFunction } from 'i18next';
import { workflowRunTargetSnapshot030, openWorkflowRun030 } from '../../services/operateWorkspace';
import { inspectionFixture030 } from '../../services/agsdl/runInspection030.testSupport';
import { useAppStore } from '../../stores/useAppStore';
import { notify } from '../ui/toastService';
import { useNotificationCenterStore } from '../../stores/useNotificationCenterStore';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { operateRunKey, type OperateRunInput } from '../../services/operateInboxModel';
import { openWorkflowNotificationContext } from '../../composition/openWorkflowNotificationContext';
import { emitRunAttentionNotification, isRunEventVisible, reconcileRunNotifications } from './RunAttentionNotifications';

const t = ((_key: string, fallback: string) => fallback) as unknown as TFunction;
const appState = useAppStore.getState();
const send = spyOn(notify, 'actionRequired').mockImplementation(() => 'id');
afterEach(() => { send.mockClear(); openWorkflowRun030(null); useAppStore.setState(appState, true); });

it('opens the waiting run in Operate from its notification', () => {
  const scope = inspectionFixture030().state.scope;
  const event = { key: 'operate-run:request:r1', kind: 'approval' as const, systemLabel: 'Articles', runLabel: 'October review',
    title: 'Publish?', target: { scope }, requestId: 'r1', instanceId: 'writer-1' };
  emitRunAttentionNotification(event, t);
  const [title, options] = send.mock.calls[0];
  expect(title).toBe('Approval required');
  expect(options).toMatchObject({ category: 'task_attention_required', workflowNavigation: { kind: 'run', requestId: 'r1' }, description: 'Articles · Publish?', notificationKey: event.key });
  void options.actions![0].onClick();
  expect(useAppStore.getState().mode).toBe('Implement');
  expect(workflowRunTargetSnapshot030()).toMatchObject({ scope, requestId: 'r1', instanceId: 'writer-1' });
  expect(isRunEventVisible({ ...event, requestId: 'r2' })).toBe(false);
  openWorkflowRun030(null);
  expect(isRunEventVisible(event)).toBe(false);

  emitRunAttentionNotification({ ...event, key: 'operate-run:finished:k', kind: 'failed', title: null, requestId: undefined, instanceId: undefined }, t);
  expect(send.mock.calls[1]).toMatchObject(['Run failed', { category: 'task_run_error', tone: 'error', description: 'Articles · October review' }]);
});

it('keeps restored actions during discovery and removes them only after a confirmed resolution', async () => {
  const run: OperateRunInput = {
    scope: inspectionFixture030().state.scope, location: { kind: 'local' },
    systemLabel: 'Articles', status: 'active', threads: [], unlinkedRequests: [], stale: false,
  };
  const id = 'operate-run:request:pending';
  const navigation = { kind: 'run' as const, runKey: operateRunKey(run), requestId: 'pending' };
  const center = useNotificationCenterStore;
  const previous = useOperateInboxStore.getState().runs;
  try {
    center.getState().upsertItem({ id, workflowNavigation: navigation, category: 'task_attention_required',
      level: 'info', variant: 'actionable', title: 'Review', createdAt: new Date().toISOString(), readAt: null });
    reconcileRunNotifications([], new Set());
    reconcileRunNotifications([{ ...run, stale: true }], new Set());
    reconcileRunNotifications([run], new Set([id]));
    expect(center.getState().items.find(item => item.id === id)?.workflowNavigation).toEqual(navigation);
    useOperateInboxStore.setState({ runs: [run] });
    await openWorkflowNotificationContext(navigation);
    expect(workflowRunTargetSnapshot030()).toMatchObject({ scope: run.scope, requestId: 'pending' });
    reconcileRunNotifications([run], new Set());
    expect(center.getState().items.some(item => item.id === id)).toBe(false);
  } finally {
    useOperateInboxStore.setState({ runs: previous });
    center.getState().removeItem(id);
  }
});
