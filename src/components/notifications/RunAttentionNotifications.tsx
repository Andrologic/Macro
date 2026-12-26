import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { isAppForeground } from '../../services/desktopNotifications';
import { operateRunKey, type OperateRunInput } from '../../services/operateInboxModel';
import { isOperateWorkspace, matchesOperateRun, workflowRunTargetSnapshot030 } from '../../services/operateWorkspace';
import { createRunAttentionObserver, RUN_ATTENTION_KEY_PREFIX, type RunAttentionEvent } from '../../services/runAttentionEvents';
import { useAppStore } from '../../stores/useAppStore';
import { useNotificationCenterStore } from '../../stores/useNotificationCenterStore';
import { openOperateRun, subscribeOperateInbox, useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { notify } from '../ui/toastService';

// Retain what was announced across StrictMode, language changes and shell remounts.
const observeRuns = createRunAttentionObserver(Date.now());

const titles = {
  'thread-error': ['notifications.workflow.threadErrorTitle', 'Agent blocked'],
  'thread-interrupted': ['notifications.workflow.threadInterruptedTitle', 'Agent interrupted'],
  approval: ['notifications.workflow.approvalTitle', 'Approval required'],
  question: ['notifications.workflow.questionnaireTitle', 'Question waiting'],
  succeeded: ['notifications.workflow.runSucceededTitle', 'Run completed'],
  failed: ['notifications.workflow.runFailedTitle', 'Run failed'],
  interrupted: ['notifications.workflow.runInterruptedTitle', 'Run interrupted'],
} as const;

export function emitRunAttentionNotification(event: RunAttentionEvent, t: TFunction): void {
  const [titleKey, fallback] = titles[event.kind];
  notify.actionRequired(t(titleKey, fallback), {
    notificationKey: event.key,
    category: event.requestId ? 'task_attention_required' : event.kind === 'succeeded' ? 'task_run_completed' : 'task_run_error',
    workflowNavigation: {
      kind: 'run',
      runKey: operateRunKey({ scope: event.target.scope, location: event.target.location ?? { kind: 'local' } }),
      requestId: event.requestId,
      instanceId: event.instanceId,
    },
    tone: event.kind === 'failed' || event.kind === 'thread-error' ? 'error' : event.kind.endsWith('interrupted') ? 'warning' : 'info',
    description: [event.systemLabel, event.title ?? event.runLabel].filter((item, index, all) => item && all.indexOf(item) === index).join(' · '),
    actions: [{
      label: t('notifications.workflow.openAction', 'Open'),
      variant: 'primary',
      onClick: () => {
        useAppStore.getState().setMode('Implement');
        openOperateRun(event.target, event.requestId, event.instanceId);
      },
    }],
  });
}

// A missing run may still be loading, or its remote machine may be offline.
export function reconcileRunNotifications(runs: readonly OperateRunInput[], activeKeys: ReadonlySet<string>) {
  const known = new Set(runs.filter(run => !run.stale).map(operateRunKey));
  for (const { id, workflowNavigation } of useNotificationCenterStore.getState().items) {
    if (!id.startsWith(RUN_ATTENTION_KEY_PREFIX) || activeKeys.has(id)) continue;
    if (workflowNavigation?.kind === 'run' && known.has(workflowNavigation.runKey)) notify.resolve(id);
  }
}

export function isRunEventVisible(event: RunAttentionEvent): boolean {
  if (!isAppForeground() || !isOperateWorkspace(useAppStore.getState().mode)) return false;
  const target = workflowRunTargetSnapshot030();
  if (!target || !matchesOperateRun(target, event.target)) return false;
  if (event.requestId) return event.requestId === target.requestId;
  if (event.instanceId) return event.instanceId === target.instanceId;
  return !target.requestId && !target.instanceId && !target.agentName;
}

/** Announces a run that waits for the user or has ended, whichever workspace is shown. */
export const RunAttentionNotifications = () => {
  const { t } = useTranslation();
  useEffect(() => {
    const sync = () => {
      const { runs, nowMs, hiddenAgents, loading, readFailed } = useOperateInboxStore.getState();
      const { fresh, activeKeys } = observeRuns(runs, nowMs, hiddenAgents);
      fresh.forEach(event => {
        if (!isRunEventVisible(event)) emitRunAttentionNotification(event, t);
      });
      if (!loading && !readFailed) reconcileRunNotifications(runs, activeKeys);
    };
    const stopStore = useOperateInboxStore.subscribe((next, previous) => {
      if (next.runs !== previous.runs || next.nowMs !== previous.nowMs || next.loading !== previous.loading || next.readFailed !== previous.readFailed) sync();
    });
    const stopInbox = subscribeOperateInbox();
    return () => { stopStore(); stopInbox(); };
  }, [t]);
  return null;
};
