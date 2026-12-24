import { afterEach, expect, it, spyOn } from 'bun:test';
import type { TFunction } from 'i18next';
import { workflowRunTargetSnapshot030, openWorkflowRun030 } from '../../services/operateWorkspace';
import { inspectionFixture030 } from '../../services/agsdl/runInspection030.testSupport';
import { useAppStore } from '../../stores/useAppStore';
import { notify } from '../ui/toastService';
import { emitRunAttentionNotification } from './RunAttentionNotifications';

const t = ((_key: string, fallback: string) => fallback) as unknown as TFunction;
const appState = useAppStore.getState();
const send = spyOn(notify, 'actionRequired').mockImplementation(() => 'id');
afterEach(() => { send.mockClear(); openWorkflowRun030(null); useAppStore.setState(appState, true); });

it('opens the waiting run in Operate from its notification', () => {
  const scope = inspectionFixture030().state.scope;
  const event = { key: 'operate-run:request:r1', kind: 'approval' as const, systemLabel: 'Articles', runLabel: 'October review',
    title: 'Publish?', target: { scope }, requestId: 'r1' };
  emitRunAttentionNotification(event, t);
  const [title, options] = send.mock.calls[0];
  expect(title).toBe('Approval required');
  expect(options).toMatchObject({ category: 'task_attention_required', description: 'Articles · Publish?', notificationKey: event.key });
  void options.actions![0].onClick();
  expect(useAppStore.getState().mode).toBe('Implement');
  expect(workflowRunTargetSnapshot030()).toMatchObject({ scope, requestId: 'r1' });

  emitRunAttentionNotification({ ...event, key: 'operate-run:finished:k', kind: 'failed', title: null, requestId: undefined }, t);
  expect(send.mock.calls[1]).toMatchObject(['Run failed', { category: 'task_run_completed', tone: 'error', description: 'Articles · October review' }]);
});
