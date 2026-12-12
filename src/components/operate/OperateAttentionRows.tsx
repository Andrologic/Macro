import { operateMachine, useOperateSelection } from '../../services/operateWorkspace';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { useRef, useState } from 'react';
import {
  operateSnoozeDeadlineWarning, type OperateAttentionRow, type OperateThreadRow,
} from '../../services/operateInboxModel';
import {
  controlOperateRun, markOperateRunOpened, openOperateRun, showOperateGraph, inspectOperateThread, snoozeOperateThread,
} from '../../stores/useOperateInboxStore';
import { notify } from '../ui/toastService';
import type { SidebarMenuPosition } from '../ui/SidebarMenu';
import { OperateElapsed, OperateMarkers, OperateMenuItem, useOperateFormat } from './OperateColumnParts';
import {
  OperateChip, OperateContext, OperateMenuSeparator, OperateMeta, OperateRow,
} from './OperateRow';
import { OperateSnoozeDialog, OperateSnoozeMenu } from './OperateSnooze';
import { operatorErrorKey030 } from '../../services/agsdl/operator030';
import {
  operateReasonPresentation, operateRunAttentionGesture, operateRunPresentation, operateThreadGesture,
  operateThreadState,
} from './operateColumnModel';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

const gestureIcon = { answer: 'message-circle-question', review: 'shield', viewResult: 'check-circle', viewError: 'circle-x', open: 'message-circle' } as const;

/** A thread listed in "À traiter" or "Reportés", or under its run. */
export function OperateThreadRowView({ thread, variant, runFinished = false }: {
  thread: OperateThreadRow; variant: 'attention' | 'snoozed' | 'run'; runFinished?: boolean;
}) {
  const { t } = useAgsdlTranslation();
  const { clock, moment, full } = useOperateFormat();
  const attention = variant === 'attention';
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
  const status = state === 'available' ? { icon: 'message-circle' as const, tone: 'muted' as const }
    : state === 'working' ? operateRunPresentation.active
    : state === 'done' ? operateRunPresentation.succeeded : operateReasonPresentation[state];
  const reasonWord = inRun ? t(`agsdl.inbox.threadState.${state}`) : t(`agsdl.inbox.reason.${reason}`);
  const taskName = thread.taskLabel ?? thread.agentLabel;
  const heading = taskName;
  const selection = useOperateSelection();
  const target = selection.kind === 'agents' ? selection.target : null;
  const selected = !!target && target.machineId === operateMachine(thread.location) && sameHumanScope030(target.scope, thread.scope) && target.instanceId === thread.instanceId;
  const gesture = operateThreadGesture(thread);
  const verb = t(`agsdl.inbox.action.${gesture}`);
  const runLabel = `${thread.systemLabel} · ${thread.runLabel}`;
  const day = (time: number) => new Date(time).toDateString() === new Date().toDateString() ? clock(time) : moment(time);
  const returns = variant === 'snoozed' && snoozedUntil !== null ? t('agsdl.inbox.returns', { time: day(snoozedUntil) }) : null;
  const deadline = thread.request && thread.responseDeadlineMs !== null ? t('agsdl.inbox.deadline', { time: day(thread.responseDeadlineMs) }) : null;
  const cardDetails = [taskName, runLabel, taskName !== thread.agentLabel && thread.agentLabel,
    attention && reasonWord, deadline].filter(Boolean).join('\n');
  const pastReturn = variant === 'snoozed' && snoozedUntil !== null && operateSnoozeDeadlineWarning(thread, snoozedUntil) !== null;
  const canSnooze = thread.canSnooze;
  const startSnooze = (position: SidebarMenuPosition) => setSnoozeMenu(position);
  const openPrimary = () => void inspectOperateThread(thread).catch(failed);
  const applyControl = async () => {
    if (!action || pending) return;
    setPending(true);
    try { await controlOperateRun(thread, action); }
    catch (error) { notify.error(t(`agsdl.operator.${operatorErrorKey030(error)}`)); }
    finally { setPending(false); }
  };
  return <>
    <OperateRow status={status} title={heading} titleTip={cardDetails} dimmed={thread.hidden && !attention}
      prominent={attention} selected={selected}
      context={inRun ? undefined : <button type="button" className="pointer-events-auto block w-full min-w-0 text-left hover:underline"
        aria-label={[t('agsdl.graph'), runLabel].join(' · ')} onClick={() => showOperateGraph(thread)}>
        <OperateContext system={thread.systemLabel} run={thread.runLabel} />
      </button>}
      openLabel={inRun ? `${taskName} · ${reasonWord}` : [verb, thread.runLabel, taskName, taskName !== thread.agentLabel && thread.agentLabel].filter(Boolean).join(' · ')}
      openTitle={cardDetails}
      openRef={openRef} onOpen={openPrimary}
      markers={<OperateMarkers hidden={thread.hidden} location={thread.location} />}
      time={attention ? deadline ?? <OperateElapsed ms={thread.elapsedMs} at={thread.activityAtMs} /> : undefined}
      meta={<OperateMeta word={reasonWord} tone={status.tone} parts={[
        taskName !== thread.agentLabel && thread.agentLabel, !inRun && thread.projectLabel,
        deadline, pastReturn && <span className="text-amber-500">{t('agsdl.inbox.deadlineBeforeReturn')}</span>]} />}
      end={returns ? <OperateChip label={returns} tone="muted" title={snoozedUntil === null ? undefined : t('agsdl.inbox.returns', { time: full(snoozedUntil) })} /> : undefined}
      quickAction={canSnooze && attention
        ? { icon: 'clock', label: t('agsdl.inbox.snooze'), onClick: event => {
          const rect = event.currentTarget.getBoundingClientRect();
          startSnooze({ left: rect.right - 208, top: rect.bottom + 4 });
        } } : undefined}
      menuLabel={heading}
      renderMenu={(close, position) => <>
        {thread.request && <OperateMenuItem icon={gestureIcon[gesture]} onClick={() => { close(); openPrimary(); }}>{verb}</OperateMenuItem>}
        <OperateMenuItem icon="workflow" onClick={() => { close(); openOperateRun(thread); }}>{t('agsdl.inbox.menu.openRun')}</OperateMenuItem>
        {action && <OperateMenuItem icon={action.kind === 'resumeWork' ? 'play' : 'pause'} disabled={pending}
          onClick={() => { close(); void applyControl(); }}>{t(`agsdl.operator.${action.kind}`)}</OperateMenuItem>}
        {canSnooze && <>
          <OperateMenuSeparator />
          <OperateMenuItem icon="clock" onClick={() => { close(); startSnooze(position); }}>
            {t(variant === 'snoozed' ? 'agsdl.inbox.menu.editSnooze' : 'agsdl.inbox.menu.snooze')}</OperateMenuItem>
        </>}
      </>} />
    {snoozeMenu && <OperateSnoozeMenu deadline={thread.responseDeadlineMs} onSnooze={until => snoozeOperateThread(thread, until)} position={snoozeMenu} onClose={() => setSnoozeMenu(null)}
      onCustom={() => setSnoozeDialog(true)} />}
    {snoozeDialog && <OperateSnoozeDialog deadline={thread.responseDeadlineMs} onSnooze={until => snoozeOperateThread(thread, until)} returnFocusRef={openRef} onClose={() => setSnoozeDialog(false)} />}
  </>;
}

type RunAttention = Extract<OperateAttentionRow, { kind: 'runAttention' }>;
/**
 * A run-level item: a finished run not opened yet, or a request the engine could
 * not tie to a thread. It has no agent: a result is named by its run, a request
 * by the authored step name when its occurrence is known.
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
  const title = item.taskLabel || run.runLabel;
  const selection = useOperateSelection();
  const target = selection.kind === 'agents' ? selection.target : null;
  const day = (time: number) => new Date(time).toDateString() === new Date().toDateString() ? clock(time) : moment(time);
  const deadline = item.responseDeadlineMs === null ? null : t('agsdl.inbox.deadline', { time: day(item.responseDeadlineMs) });
  const cardDetails = [item.taskLabel, runLabel, word, deadline].filter(Boolean).join('\n');
  const open = () => openOperateRun(run, item.requestId);
  return <OperateRow status={status} title={title} titleTip={cardDetails} prominent
    selected={!!target && !target.instanceId && target.machineId === operateMachine(run.location) && sameHumanScope030(target.scope, run.scope)}
    meta={<OperateMeta word={word} tone={status.tone} parts={[run.projectLabel]} />}
    context={<OperateContext system={run.systemLabel} run={item.taskLabel ? run.runLabel : undefined} />}
    openLabel={[verb, run.runLabel, item.taskLabel].filter(Boolean).join(' · ')} openTitle={cardDetails} onOpen={open}
    markers={<OperateMarkers location={run.location} />}
    time={deadline ?? <OperateElapsed ms={item.elapsedMs} at={markedAt} />}
    menuLabel={title}
    renderMenu={close => <>
      <OperateMenuItem icon={gestureIcon[gesture]} onClick={() => { close(); open(); }}>{verb}</OperateMenuItem>
      {finished && <OperateMenuItem icon="check" onClick={() => { close(); void markOperateRunOpened(run).catch(failed); }}>{t('agsdl.inbox.menu.markRead')}</OperateMenuItem>}
    </>} />;
}
