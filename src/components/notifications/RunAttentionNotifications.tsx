import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { isAppForeground } from '../../services/desktopNotifications';
import { isOperateWorkspace } from '../../services/operateWorkspace';
import { createRunAttentionObserver, RUN_ATTENTION_KEY_PREFIX, type RunAttentionEvent } from '../../services/runAttentionEvents';
import { useAppStore } from '../../stores/useAppStore';
import { useNotificationCenterStore } from '../../stores/useNotificationCenterStore';
import { openOperateRun, subscribeOperateInbox, useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { notify } from '../ui/toastService';

// Retain what was announced across StrictMode, language changes and shell remounts.
const observeRuns = createRunAttentionObserver(Date.now());

const titles = {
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
    category: event.requestId ? 'task_attention_required' : 'task_run_completed',
    tone: event.kind === 'failed' ? 'error' : event.kind === 'interrupted' ? 'warning' : 'info',
    description: [event.systemLabel, event.title ?? event.runLabel].filter((item, index, all) => item && all.indexOf(item) === index).join(' · '),
    actions: [{
      label: t('notifications.workflow.openAction', 'Open'),
      variant: 'primary',
      onClick: () => {
        useAppStore.getState().setMode('Implement');
        openOperateRun(event.target, event.requestId);
      },
    }],
  });
}

/** Announces a run that waits for the user or has ended, whichever workspace is shown. */
export const RunAttentionNotifications = () => {
  const { t } = useTranslation();
  useEffect(() => {
    const sync = () => {
      const { runs, nowMs, hiddenAgents, loading, readFailed } = useOperateInboxStore.getState();
      const { fresh, activeKeys } = observeRuns(runs, nowMs, hiddenAgents);
      // Operate already lists these on screen.
      const visible = isAppForeground() && isOperateWorkspace(useAppStore.getState().mode);
      if (!visible) fresh.forEach(event => emitRunAttentionNotification(event, t));
      if (loading || readFailed) return;
      const center = useNotificationCenterStore.getState();
      for (const { id } of center.items) {
        if (!id.startsWith(RUN_ATTENTION_KEY_PREFIX) || activeKeys.has(id)) continue;
        notify.dismiss(id);
        center.removeItem(id);
      }
    };
    const stopStore = useOperateInboxStore.subscribe((next, previous) => { if (next.runs !== previous.runs) sync(); });
    const stopInbox = subscribeOperateInbox();
    return () => { stopStore(); stopInbox(); };
  }, [t]);
  return null;
};
