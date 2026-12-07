import { useRef, useState } from 'react';
import {
  operateSnoozeDeadlineWarning, type OperateAttentionRow, type OperateThreadRow,
} from '../../services/operateInboxModel';
import {
  controlOperateRun, markOperateRunOpened, openOperateRun, openOperateThread,
} from '../../stores/useOperateInboxStore';
import { workflowAgentTaskId } from '../../services/workflowAgentTasks';
import { useAppStore } from '../../stores/useAppStore';
import { notify } from '../ui/toastService';
import type { SidebarMenuPosition } from '../ui/SidebarMenu';
import { OperateElapsed, OperateMarkers, OperateMenuItem, useOperateFormat } from './OperateColumnParts';
import {
  OperateChip, OperateContext, OperateGestureLabel, OperateMenuSeparator, OperateMeta, OperateRow,
} from './OperateRow';
import { OperateSnoozeDialog, OperateSnoozeMenu } from './OperateSnooze';
import { operatorErrorKey030 } from '../../services/agsdl/operator030';
import {
  operateReasonPresentation, operateRunAttentionGesture, operateRunPresentation, operateThreadGesture,
  operateThreadState, operateThreadTitle, type OperateGesture,
} from './operateColumnModel';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

const gestureIcon = { answer: 'message-circle-question', review: 'shield', viewResult: 'check-circle', viewError: 'circle-x', open: 'message-circle' } as const;

/** A thread listed in "À traiter" or "Reportés", or under its run. */
export function OperateThreadRowView({ thread, variant, runFinished = false }: {
  thread: OperateThreadRow; variant: 'attention' | 'snoozed' | 'run'; runFinished?: boolean;
}) {
  const { t } = useAgsdlTranslation();
  const { clock, moment, full } = useOperateFormat();
  const selected = useAppStore(state => thread.location.kind === 'local'
    && state.selectedTaskId === workflowAgentTaskId(thread.scope.systemStartId, thread.instanceId));
  const openRef = useRef<HTMLButtonElement>(null);
  const [snoozeMenu, setSnoozeMenu] = useState<SidebarMenuPosition | null>(null);
  const [snoozeDialog, setSnoozeDialog] = useState(false);
  const failed = () => notify.error(t('agsdl.inbox.actionFailed'));
  const [pending, setPending] = useState(false);
  const action = thread.operatorAction;
  const reason = thread.reason ?? 'activity';
  const snoozedUntil = thread.facts?.snoozeUntilMs ?? null;
  const inRun = variant === 'run';
  const state = inRun ? operateThreadState(thread, runFinished) : reason;
  const status = state === 'working' ? operateRunPresentation.active
    : state === 'done' ? operateRunPresentation.succeeded : operateReasonPresentation[state];
  const reasonWord = inRun ? t(`agsdl.inbox.threadState.${state}`) : t(`agsdl.inbox.reason.${reason}`);
  const naming = inRun ? { kind: 'agent' as const } : operateThreadTitle(thread);
  const heading = naming.kind === 'request' ? naming.text
    : naming.kind === 'untitled' ? `${t(`agsdl.inbox.untitled.${naming.reason}`)} · ${thread.agentLabel}` : thread.agentLabel;
  const gesture: OperateGesture = operateThreadGesture(thread);
  const verb = t(`agsdl.inbox.action.${gesture}`);
  const runLabel = `${thread.systemLabel} · ${thread.runLabel}`;
  const day = (time: number) => new Date(time).toDateString() === new Date().toDateString() ? clock(time) : moment(time);
  const returns = variant === 'snoozed' && snoozedUntil !== null ? t('agsdl.inbox.returns', { time: day(snoozedUntil) }) : null;
  const deadline = thread.request && thread.responseDeadlineMs !== null ? t('agsdl.inbox.deadline', { time: day(thread.responseDeadlineMs) }) : null;
  const pastReturn = variant === 'snoozed' && snoozedUntil !== null && operateSnoozeDeadlineWarning(thread, snoozedUntil) !== null;
  // The agent is the title unless a request names the card; then it follows as context.
  const agent = naming.kind === 'agent' ? null : thread.agentLabel;
  const canSnooze = thread.canSnooze;
  const startSnooze = (position: SidebarMenuPosition) => setSnoozeMenu(position);
  const openPrimary = () => void openOperateThread(thread).catch(failed);
  const applyControl = async () => {
    if (!action || pending) return;
    setPending(true);
    try { await controlOperateRun(thread, action); }
    catch (error) { notify.error(t(`agsdl.operator.${operatorErrorKey030(error)}`)); }
    finally { setPending(false); }
  };
  return <>
    <OperateRow status={status} title={heading} titleTip={`${heading}\n${runLabel}`} selected={selected} dimmed={thread.hidden && variant !== 'attention'}
      prominent={variant === 'attention'}
      context={inRun ? undefined : <OperateContext system={thread.systemLabel} run={thread.runLabel} />}
      openLabel={inRun ? `${thread.agentLabel} · ${reasonWord}` : `${verb} · ${heading}`}
      openTitle={inRun ? `${thread.agentLabel} · ${runLabel}` : `${heading}\n${runLabel}`}
      openRef={openRef} onOpen={openPrimary}
      markers={<OperateMarkers hidden={thread.hidden} location={thread.location} />}
      time={variant === 'attention' ? <OperateElapsed ms={thread.elapsedMs} at={thread.activityAtMs} /> : undefined}
      meta={<OperateMeta word={reasonWord} tone={status.tone} parts={inRun ? [] : [
        deadline, pastReturn && <span className="text-amber-500">{t('agsdl.inbox.deadlineBeforeReturn')}</span>, agent]} />}
      end={variant === 'attention' ? <OperateGestureLabel label={verb} />
        : returns ? <OperateChip label={returns} tone="muted" title={snoozedUntil === null ? undefined : t('agsdl.inbox.returns', { time: full(snoozedUntil) })} /> : undefined}
      quickAction={canSnooze && variant === 'attention'
        ? { icon: 'clock', label: t('agsdl.inbox.snooze'), onClick: event => {
          const rect = event.currentTarget.getBoundingClientRect();
          startSnooze({ left: rect.right - 208, top: rect.bottom + 4 });
        } } : undefined}
      menuLabel={heading}
      renderMenu={(close, position) => <>
        {thread.request && <OperateMenuItem icon={gestureIcon[gesture]} onClick={() => { close(); openPrimary(); }}>{verb}</OperateMenuItem>}
        <OperateMenuItem icon="message-circle" onClick={() => { close(); void openOperateThread(thread, 'conversation').catch(failed); }}>{t('agsdl.inbox.menu.openThread')}</OperateMenuItem>
        <OperateMenuItem icon="workflow" onClick={() => { close(); openOperateRun(thread); }}>{t('agsdl.inbox.menu.openRun')}</OperateMenuItem>
        {action && <OperateMenuItem icon={action.kind === 'resumeWork' ? 'play' : 'pause'} disabled={pending}
          onClick={() => { close(); void applyControl(); }}>{t(`agsdl.operator.${action.kind}`)}</OperateMenuItem>}
        {canSnooze && <>
          <OperateMenuSeparator />
          <OperateMenuItem icon="clock" onClick={() => { close(); startSnooze(position); }}>
            {t(variant === 'snoozed' ? 'agsdl.inbox.menu.editSnooze' : 'agsdl.inbox.menu.snooze')}</OperateMenuItem>
        </>}
      </>} />
    {snoozeMenu && <OperateSnoozeMenu thread={thread} position={snoozeMenu} onClose={() => setSnoozeMenu(null)}
      onCustom={() => setSnoozeDialog(true)} />}
    {snoozeDialog && <OperateSnoozeDialog thread={thread} returnFocusRef={openRef} onClose={() => setSnoozeDialog(false)} />}
  </>;
}

type RunAttention = Extract<OperateAttentionRow, { kind: 'runAttention' }>;
/**
 * A run-level item: a finished run not opened yet, or a request the engine could
 * not tie to a thread. It has no agent: a result is named by its run, a request
 * by its title with the run as context.
 */
export function OperateRunAttentionRowView({ item }: { item: RunAttention }) {
  const { t } = useAgsdlTranslation();
  const { clock, moment } = useOperateFormat();
  const { run } = item;
  const finished = item.reason === 'finished';
  // A result tells how the run really ended, not only that it ended.
  const status = finished ? operateRunPresentation[run.status] : operateReasonPresentation[item.reason];
  const gesture = operateRunAttentionGesture(item);
  const verb = t(`agsdl.inbox.action.${gesture}`);
  const word = finished ? t(`agsdl.inbox.status.${run.status}`) : t(`agsdl.inbox.reason.${item.reason}`);
  const failed = () => notify.error(t('agsdl.inbox.actionFailed'));
  const markedAt = finished ? run.finishedAtMs : run.startedAtMs;
  const runLabel = `${run.systemLabel} · ${run.runLabel}`;
  const untitled = !finished && !item.request?.title
    ? t(`agsdl.inbox.untitled.${item.reason === 'question' ? 'question' : 'approval'}`) : null;
  const title = finished ? run.runLabel : item.request?.title ?? untitled ?? run.runLabel;
  const day = (time: number) => new Date(time).toDateString() === new Date().toDateString() ? clock(time) : moment(time);
  const deadline = item.responseDeadlineMs === null ? null : t('agsdl.inbox.deadline', { time: day(item.responseDeadlineMs) });
  const open = () => openOperateRun(run, item.requestId);
  return <OperateRow status={status} title={title} titleTip={`${title}\n${runLabel}`} unread={finished} prominent
    context={finished ? <OperateContext system={run.systemLabel} /> : <OperateContext system={run.systemLabel} run={run.runLabel} />}
    openLabel={`${verb} · ${title}`} openTitle={`${title}\n${runLabel}`} onOpen={open}
    markers={<OperateMarkers location={run.location} />}
    time={<OperateElapsed ms={item.elapsedMs} at={markedAt} />}
    meta={<OperateMeta word={word} tone={status.tone} parts={[finished && t('agsdl.inbox.unread'), deadline]} />}
    end={<OperateGestureLabel label={verb} />}
    menuLabel={title}
    renderMenu={close => <>
      <OperateMenuItem icon={gestureIcon[gesture]} onClick={() => { close(); open(); }}>{verb}</OperateMenuItem>
      {finished && <OperateMenuItem icon="check" onClick={() => { close(); void markOperateRunOpened(run).catch(failed); }}>{t('agsdl.inbox.menu.markRead')}</OperateMenuItem>}
    </>} />;
}
