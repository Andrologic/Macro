import { matchesOperateRun, useOperateSelection } from '../../services/operateWorkspace';
import { Suspense, lazy, useRef, useState } from 'react';
import { formatRelativeTimeShort } from '../../i18n/format';
import { isFinishedOperateRun, type OperateRunRow } from '../../services/operateInboxModel';
import { architectLaunch } from '../../services/ipc/architectLaunch';
import { workflowRunAccessSnapshot030 } from '../../services/workflowAgentTasks';
import { operatorErrorKey030 } from '../../services/agsdl/operator030';
import {
  controlOperateRun, deleteOperateRun, markOperateRunOpened, openOperateRun, terminateOperateRun,
} from '../../stores/useOperateInboxStore';
import { ConfirmPromptModal } from '../ui/ConfirmPromptModal';
import { notify } from '../ui/toastService';
import {
  OperateMarkers, OperateMenuItem, useOperateFormat,
} from './OperateColumnParts';
import { OperateRow, OperateContext, OperateMenuSeparator, OperateMeta } from './OperateRow';
import { formatOperateElapsed, operateRunLabels, operateRunPresentation } from './operateColumnModel';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

const ArchiveRunSecrets = lazy(() => import('./ArchitectLaunchDialog').then(module => ({ default: module.ArchiveRunSecrets })));

// A run with no visible conversation, or the controls of an explicitly filtered run.
export function OperateRunRowView({ run, nowMs, clearFilter }: { run: OperateRunRow; nowMs: number; clearFilter?: () => void }) {
  const { t } = useAgsdlTranslation();
  const { locale, full } = useOperateFormat();
  const openRef = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState<'stop' | 'delete' | null>(null);
  const [editingSecrets, setEditingSecrets] = useState(false);
  const archiveRun = run.location.kind === 'local' && workflowRunAccessSnapshot030()
    .find(entry => entry.archiveRuns?.has(run.scope.systemStartId))?.archiveRuns?.get(run.scope.systemStartId);
  const [pending, setPending] = useState(false);
  const [failedAction, setFailedAction] = useState(false);
  const { full: title, suffix } = operateRunLabels(run.systemLabel, run.runLabel);
  const caption = suffix || run.projectLabel || (run.systemLabel !== run.runLabel ? run.systemLabel : undefined);
  const selection = useOperateSelection();
  const target = selection.kind === 'agents' ? selection.target : null;
  const selected = target && (!target.requestId || !run.waitingRequests) && !target.agentName && !target.instanceId &&
    !(run.waitingRequests === 1 && !run.threads.some(thread => thread.request)) &&
    matchesOperateRun(target, run);
  const finished = isFinishedOperateRun(run.status);
  const status = operateRunPresentation[run.status];
  const waiting = run.waitingRequests > 0;
  const stopping = pending || run.status === 'stopping';
  const failed = () => notify.error(t('agsdl.inbox.actionFailed'));
  const statusWord = t(`agsdl.inbox.status.${run.status}`);
  const waitingWord = waiting ? t('agsdl.inbox.waiting', { count: run.waitingRequests }) : null;
  const metaParts = [
    waitingWord,
    run.stale && t('agsdl.run030.staleShort'),
  ];
  const at = finished ? run.finishedAtMs : run.startedAtMs;
  const time = at === null ? null : finished ? formatRelativeTimeShort(at, nowMs, locale) : formatOperateElapsed(nowMs - at, locale) ?? t('agsdl.inbox.justNow');
  const submit = async () => {
    setPending(true); setFailedAction(false);
    try {
      if (confirming === 'delete') await deleteOperateRun(run);
      else await terminateOperateRun(run);
      setConfirming(null);
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'DELETE_CLEANUP_PENDING') {
        notify.warning(t('agsdl.inbox.deleteDialog.cleanupPending'));
        setConfirming(null);
      } else setFailedAction(true);
    } finally { setPending(false); }
  };
  const action = run.operatorAction;
  const control = async () => {
    if (!action) return;
    setPending(true);
    try { await controlOperateRun(run, action); }
    catch (error) { notify.error(t(`agsdl.operator.${operatorErrorKey030(error)}`)); }
    finally { setPending(false); }
  };
  const dialog = confirming === 'delete' ? 'deleteDialog' : 'terminateDialog';
  return <div data-operate-run>
    <OperateRow title={suffix ? run.systemLabel : run.runLabel} titleTip={title} status={status} selected={!!selected}
      context={caption ? <OperateContext system={caption} run={statusWord} /> : statusWord}
      markers={<OperateMarkers location={run.location} />}
      quickAction={clearFilter && { icon: 'funnel-x', label: t('agsdl.inbox.removeFilter', { filter: run.runLabel }), persistent: true, onClick: clearFilter }}
      time={time && <span className="text-[10px] tabular-nums" title={at === null ? undefined : full(at)}>{time}</span>}
      meta={(waiting || run.stale) && <OperateMeta tone={status.tone} parts={metaParts} />}
      openLabel={[title, statusWord, waitingWord].filter(Boolean).join(' · ')} openTitle={title}
      openRef={openRef} onOpen={() => openOperateRun(run)} menuLabel={title}
      renderMenu={close => <>
        <OperateMenuItem icon="workflow" onClick={() => { close(); openOperateRun(run); }}>{t('agsdl.inbox.menu.openRun')}</OperateMenuItem>
        {run.unopened && <OperateMenuItem icon="check" onClick={() => { close(); void markOperateRunOpened(run).catch(failed); }}>{t('agsdl.inbox.menu.markRead')}</OperateMenuItem>}
        {archiveRun && <>
          <OperateMenuItem icon="folder-open" onClick={() => { close(); void architectLaunch.openFolder(run.scope.systemStartId).catch(failed); }}>
            {t('agsdl.launch.openFolder')}
          </OperateMenuItem>
          <OperateMenuItem icon="lock" onClick={() => { close(); setEditingSecrets(true); }}>
            {t('agsdl.launch.secrets')}
          </OperateMenuItem>
        </>}
        {action && <OperateMenuItem icon={action.kind === 'resumeRun' ? 'play' : 'pause'} disabled={pending}
          onClick={() => { close(); void control(); }}>{t(`agsdl.operator.${action.kind}`)}</OperateMenuItem>}
        {run.canDelete && <>
          <OperateMenuSeparator />
          <OperateMenuItem icon="trash" danger disabled={pending} onClick={() => {
            close(); setFailedAction(false); setConfirming('delete');
          }}>{t('agsdl.inbox.menu.deleteRun')}</OperateMenuItem>
        </>}
        {run.canTerminate && <>
          <OperateMenuSeparator />
          <OperateMenuItem icon="square" danger disabled={stopping} onClick={() => { close(); setFailedAction(false); setConfirming('stop'); }}>
            {t('agsdl.inbox.menu.terminate')}</OperateMenuItem>
        </>}
      </>} />
    {editingSecrets && archiveRun && <Suspense fallback={null}>
      <ArchiveRunSecrets version={archiveRun.version} onClose={() => setEditingSecrets(false)} />
    </Suspense>}
    <ConfirmPromptModal isOpen={confirming !== null} title={t(`agsdl.inbox.${dialog}.title`)}
      description={t(`agsdl.inbox.${dialog}.description`, { run: title })}
      confirmLabel={t(`agsdl.inbox.${dialog}.confirm`)} cancelLabel={t('agsdl.cancel')} confirmVariant="error"
      isSubmitting={pending} returnFocusRef={openRef}
      onCancel={() => setConfirming(null)} onConfirm={() => void submit()}>
      {confirming === 'stop' && waiting && <p className="text-xs text-muted-foreground">{t('agsdl.inbox.terminateDialog.waiting')}</p>}
      {failedAction && <p role="alert" className="text-[11px] text-destructive">{t(`agsdl.inbox.${dialog}.failed`)}</p>}
    </ConfirmPromptModal>
  </div>;
}
