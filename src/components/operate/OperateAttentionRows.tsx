import { matchesOperateRun, useOperateSelection } from '../../services/operateWorkspace';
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
  operateReasonPresentation, operateRunAttentionGesture, operateRunLabels, operateRunPresentation, operateThreadGesture,
  operateThreadState,
} from './operateColumnModel';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

const gestureIcon = { answer: 'message-circle-question', review: 'shield', viewResult: 'check-circle', viewError: 'circle-x', open: 'message-circle' } as const;

function RunIdentity({ name, system, suffix, at }: { name: string; system: string; suffix: string; at: number | null }) {
  const { moment, clock } = useOperateFormat();
  const stamp = at === null ? null : moment(at);
  const compact = at !== null && new Date(at).toDateString() === new Date().toDateString() ? clock(at) : stamp;
  const detail = suffix && suffix !== stamp ? suffix : compact;
  return <span data-operate-run-name className="flex min-w-0 items-baseline gap-1.5">
    <span className="min-w-0 truncate text-xs font-medium text-foreground">{suffix ? system : name}</span>
    {detail && <span className="ml-auto min-w-0 max-w-[48%] shrink-0 truncate text-[10px] tabular-nums text-muted-foreground group-hover/row:hidden group-focus-within/row:hidden">{detail}</span>}
  </span>;
}

/** A thread listed in "À traiter" or "Reportés", or under its run. */
export function OperateThreadRowView({ thread, runFinished = false, onFilterRun, distinguish }: {
  thread: OperateThreadRow; runFinished?: boolean; onFilterRun?: () => void; distinguish?: boolean;
}) {
  const { t } = useAgsdlTranslation();
  const { clock, moment, full } = useOperateFormat();
  const snoozed = thread.reason === 'snoozed';
  const openRef = useRef<HTMLButtonElement>(null);
  const [snoozeMenu, setSnoozeMenu] = useState<SidebarMenuPosition | null>(null);
  const [snoozeDialog, setSnoozeDialog] = useState(false);
  const failed = () => notify.error(t('agsdl.inbox.actionFailed'));
  const [pending, setPending] = useState(false);
  const action = thread.operatorAction;
  const reason = thread.reason;
  const snoozedUntil = thread.facts?.snoozeUntilMs ?? null;
  const state = reason ?? operateThreadState(thread, runFinished);
  const status = state === 'available' ? { icon: 'message-circle' as const, tone: 'muted' as const }
    : state === 'working' ? operateRunPresentation.active
    : state === 'done' ? operateRunPresentation.succeeded : operateReasonPresentation[state];
  const reasonWord = state === 'available' || state === 'working' || state === 'done'
    ? t(`agsdl.inbox.threadState.${state}`) : t(`agsdl.inbox.reason.${state}`);
  const taskName = thread.taskLabel ?? thread.agentLabel;
  const context = onFilterRun ? thread.runLabel : taskName !== thread.agentLabel ? thread.agentLabel : undefined;
  const selection = useOperateSelection();
  const target = selection.kind === 'agents' ? selection.target : null;
  const selected = !!target && matchesOperateRun(target, thread) && target.instanceId === thread.instanceId;
  const gesture = operateThreadGesture(thread);
  const verb = t(`agsdl.inbox.action.${gesture}`);
  const { full: runLabel, suffix } = operateRunLabels(thread.systemLabel, thread.runLabel);
  const showRunName = onFilterRun && (!reason || reason === 'approval' || reason === 'question');
  const following = target && !target.instanceId && !target.agentName && !target.requestId
    && state === 'working' && matchesOperateRun(target, thread);
  const identity = (distinguish || following) && showRunName ? <RunIdentity name={thread.runLabel} system={thread.systemLabel}
    suffix={suffix} at={thread.activityAtMs} /> : null;
  const day = (time: number) => new Date(time).toDateString() === new Date().toDateString() ? clock(time) : moment(time);
  const returns = snoozed && snoozedUntil !== null ? t('agsdl.inbox.returns', { time: day(snoozedUntil) }) : null;
  const deadline = thread.request && thread.responseDeadlineMs !== null ? t('agsdl.inbox.deadline', { time: day(thread.responseDeadlineMs) }) : null;
  const cardDetails = [taskName, runLabel, thread.projectLabel, taskName !== thread.agentLabel && thread.agentLabel,
    reasonWord, deadline].filter(Boolean).join('\n');
  const pastReturn = snoozed && snoozedUntil !== null && operateSnoozeDeadlineWarning(thread, snoozedUntil) !== null;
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
    <OperateRow status={following ? { ...status, tone: 'primary' } : status} title={taskName} titleTip={cardDetails} dimmed={thread.hidden && !thread.request}
      selected={selected}
      context={identity ?? (showRunName ? thread.runLabel : <OperateContext system={context ?? reasonWord} run={context ? reasonWord : undefined} />)}
      openLabel={[verb, thread.runLabel, taskName, taskName !== thread.agentLabel && thread.agentLabel].filter(Boolean).join(' · ')}
      openTitle={cardDetails}
      openRef={openRef} onOpen={openPrimary}
      markers={<OperateMarkers hidden={thread.hidden} location={thread.location} />}
      time={!snoozed ? deadline ?? (!identity && !(showRunName && suffix) && <OperateElapsed ms={thread.elapsedMs} at={thread.activityAtMs} />) : undefined}
      meta={pastReturn &&
        <OperateMeta word={t('agsdl.inbox.deadlineBeforeReturn')} />}
      end={returns ? <OperateChip label={returns} tone="muted" title={snoozedUntil === null ? undefined : t('agsdl.inbox.returns', { time: full(snoozedUntil) })} /> : undefined}
      quickAction={canSnooze && !snoozed
        ? { icon: 'clock', label: t('agsdl.inbox.snooze'), onClick: event => {
          const rect = event.currentTarget.getBoundingClientRect();
          startSnooze({ left: rect.right - 208, top: rect.bottom + 4 });
        } } : undefined}
      menuLabel={taskName}
      renderMenu={(close, position) => <>
        {thread.request && <OperateMenuItem icon={gestureIcon[gesture]} onClick={() => { close(); openPrimary(); }}>{verb}</OperateMenuItem>}
        <OperateMenuItem icon="workflow" onClick={() => { close(); openOperateRun(thread); }}>{t('agsdl.inbox.menu.openRun')}</OperateMenuItem>
        {onFilterRun && <OperateMenuItem icon="list-filter" onClick={() => { close(); onFilterRun(); }}>{t('agsdl.inbox.filterRun')}</OperateMenuItem>}
        <OperateMenuItem icon="workflow" onClick={() => { close(); showOperateGraph(thread); }}>{t('agsdl.graph')}</OperateMenuItem>
        {action && <OperateMenuItem icon={action.kind === 'resumeWork' ? 'play' : 'pause'} disabled={pending}
          onClick={() => { close(); void applyControl(); }}>{t(`agsdl.operator.${action.kind}`)}</OperateMenuItem>}
        {canSnooze && <>
          <OperateMenuSeparator />
          <OperateMenuItem icon="clock" onClick={() => { close(); startSnooze(position); }}>
            {t(snoozed ? 'agsdl.inbox.menu.editSnooze' : 'agsdl.inbox.menu.snooze')}</OperateMenuItem>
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
export function OperateRunAttentionRowView({ item, onFilterRun, distinguish }: { item: RunAttention; onFilterRun?: () => void; distinguish?: boolean }) {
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
  const { full: runLabel, suffix } = operateRunLabels(run.systemLabel, run.runLabel);
  const identity = distinguish && onFilterRun ? <RunIdentity name={run.runLabel} system={run.systemLabel}
    suffix={suffix} at={run.startedAtMs} /> : null;
  const title = item.taskLabel || run.runLabel;
  const selection = useOperateSelection();
  const target = selection.kind === 'agents' ? selection.target : null;
  const day = (time: number) => new Date(time).toDateString() === new Date().toDateString() ? clock(time) : moment(time);
  const deadline = item.responseDeadlineMs === null ? null : t('agsdl.inbox.deadline', { time: day(item.responseDeadlineMs) });
  const cardDetails = [item.taskLabel, runLabel, run.projectLabel, word, deadline].filter(Boolean).join('\n');
  const open = () => openOperateRun(run, item.requestId);
  const showingRequest = !!item.requestId && !target?.requestId && run.waitingRequests === 1;
  return <OperateRow status={status} title={title} titleTip={cardDetails} unread={finished}
    selected={!!target && !target.instanceId && !target.agentName && (target.requestId === item.requestId || showingRequest) && matchesOperateRun(target, run)}
    context={identity ?? (item.taskLabel ? (onFilterRun ? run.runLabel : word) : <OperateContext system={run.systemLabel} run={finished && run.status === 'succeeded' ? undefined : word} />)}
    openLabel={[verb, run.runLabel, item.taskLabel].filter(Boolean).join(' · ')} openTitle={cardDetails} onOpen={open}
    markers={<OperateMarkers location={run.location} />}
    time={deadline ?? (!identity && !(onFilterRun && item.taskLabel && suffix) && <OperateElapsed ms={item.elapsedMs} at={markedAt} />)}
    menuLabel={title}
    renderMenu={close => <>
      <OperateMenuItem icon={gestureIcon[gesture]} onClick={() => { close(); open(); }}>{verb}</OperateMenuItem>
      {onFilterRun && <OperateMenuItem icon="list-filter" onClick={() => { close(); onFilterRun(); }}>{t('agsdl.inbox.filterRun')}</OperateMenuItem>}
      {finished && <OperateMenuItem icon="check" onClick={() => { close(); void markOperateRunOpened(run).catch(failed); }}>{t('agsdl.inbox.menu.markRead')}</OperateMenuItem>}
    </>} />;
}
