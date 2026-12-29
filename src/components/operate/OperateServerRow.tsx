import { OperateDepartures, type VisibleRun } from './OperateDepartures';
import { useRef, useState } from 'react';
import { ConfirmPromptModal } from '../ui/ConfirmPromptModal';
import { validAnswerText, visiblePrompt } from '../../services/operateControls';
import { localDailyTiming } from '../../services/operateSchedules';
import type { createOperateServerInboxStore } from '../../stores/operateServerInboxStore';
import { useAppStore } from '../../stores/useAppStore';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import type { OperateServerRow } from '../../services/operateServerInbox';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { serverControlMessage, serverScheduleStamp } from './operateColumnModel';
import { OperateRunDetail } from './OperateRunDetail';

type Stream = ReturnType<ReturnType<typeof createOperateServerInboxStore>['connect']>;
export type ServerActions = Pick<Stream, 'createDaily' | 'scheduleReceipt' | 'launch' | 'launchReceipt' | 'revoke' | 'receipt'>
  & Partial<Pick<Stream, 'resendSchedule' | 'resend' | 'stop' | 'answer' | 'controlReceipt' | 'changeDeployment' | 'readDetail'>>;
type DeploymentRow = Extract<OperateServerRow, { kind: 'deployment' }>;

const departureLink = 'min-h-6 text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-current disabled:opacity-50';
const capabilities = ['models', 'remote_mcp', 'private_files', 'custom_scripts', 'local_network', 'browser_automation'];

// A new grant, deployment or approved plan must dismiss an open confirmation.
function consentKey(row: DeploymentRow, ...details: (string | undefined)[]) {
  return JSON.stringify([row.binding, row.deploymentId, row.revision, row.version, row.mandateId,
    row.mandateRevision, row.label, row.serverLabel, row.launchContext, ...details]);
}

function DepartureButton({ row, daily, submit, disabled, primary }: {
  primary?: boolean;
  row: DeploymentRow;
  daily?: { time: string; timeZone: string } | { start: string };
  submit: () => Promise<unknown>;
  disabled?: boolean;
}) {
  const { t } = useAgsdlTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const retry = daily && 'start' in daily;
  const label = retry ? t('agsdl.inbox.server.resendSchedule')
    : daily ? t('agsdl.inbox.server.daily') : t('agsdl.inbox.server.launchNow');
  const models = row.launchContext?.models ?? [];
  const allowed = capabilities.filter(code => row.launchContext?.capabilities.includes(code));
  async function confirm() {
    if (submitting.current || disabled) return;
    submitting.current = true;
    setOpen(false);
    setBusy(true);
    try {
      await submit();
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return <>
    {primary ? <Button type="button" size="sm" aria-haspopup="dialog" disabled={disabled || busy} onClick={() => setOpen(true)}>{label}</Button>
      : <button type="button" className={departureLink} aria-haspopup="dialog"
        disabled={disabled || busy} onClick={() => setOpen(true)}>{label}</button>}
    {open && <ConfirmPromptModal isOpen title={retry ? t('agsdl.inbox.server.consent.resendSchedule', daily)
      : daily ? t('agsdl.inbox.server.consent.daily', daily) : t('agsdl.inbox.server.consent.once')}
      description={t('agsdl.inbox.server.consent.warning')}
      confirmLabel={label} confirmDisabled={disabled || busy} cancelLabel={t('agsdl.cancel')} onCancel={() => setOpen(false)} onConfirm={confirm}>
      <div className="space-y-1 text-sm [overflow-wrap:anywhere]">
        <p className="font-medium">{row.label} · v{row.version} · {row.serverLabel}</p>
        {daily && row.scheduleRecovery?.action === 'replace' && <p>{t('agsdl.inbox.server.replaceSchedule')}</p>}
        {!row.launchContext && <p>{t('agsdl.inbox.server.consent.unavailable')}</p>}
        {models.length > 0 && <ul dir="ltr">
          {models.map(model => <li key={model}>{model}</li>)}
        </ul>}
        {allowed.length > 0 && <>
          <p className="pt-1 text-muted-foreground">{t('agsdl.inbox.server.consent.permissions')}</p>
          <ul className="list-disc pl-5">
            {allowed.map(code => <li key={code}>{t(`agsdl.inbox.server.consent.${code}`)}</li>)}
          </ul>
        </>}
      </div>
    </ConfirmPromptModal>}
  </>;
}

function DailySchedule({ row, actions }: { row: DeploymentRow; actions: ServerActions }) {
  const { t, i18n } = useAgsdlTranslation();
  const [time, setTime] = useState('08:00');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const receipt = row.canReadScheduleReceipt;
  const recovery = row.scheduleRecovery;
  const replacing = recovery?.action === 'replace';
  const start = recovery && serverScheduleStamp(
    { nextAtMs: recovery.firstAtMs, timeZone: recovery.timeZone }, i18n.resolvedLanguage, 'full');
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  async function submit(command: 'receipt' | 'resend' | 'create') {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      if (command === 'receipt') {
        await actions.scheduleReceipt(row);
      } else if (command === 'resend') {
        await actions.resendSchedule?.(row);
      } else {
        const [hour, minute] = time.split(':').map(Number);
        const timing = localDailyTiming(hour, minute);
        if (!timing || timing.timeZone !== timeZone || !await actions.createDaily(row, timing)) setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className="mt-1 flex flex-wrap items-center gap-2">
      {receipt && <>
        <span role="status">{start ? t('agsdl.inbox.server.missingSchedule', { start }) : t('agsdl.inbox.server.unconfirmed')}</span>
        <button type="button" className={departureLink} disabled={busy} onClick={() => void submit('receipt')}>
          {t('agsdl.inbox.server.checkReceipt')}
        </button>
        {recovery?.action === 'resend' && actions.resendSchedule && start &&
          <DepartureButton key={consentKey(row, recovery.requestId, start)} row={row}
            daily={{ start }} disabled={busy} submit={() => submit('resend')} />}
      </>}
      {replacing && <p className="w-full">{t('agsdl.inbox.server.replaceSchedule')}</p>}
      {(!receipt || replacing) && <>
        <Input type="time" aria-label={t('agsdl.inbox.server.localTime')} title={t('agsdl.inbox.server.localTime')}
          value={time} disabled={busy}
          className="h-7 w-28 px-1.5 text-xs dark:[color-scheme:dark]" onChange={event => { setTime(event.target.value); setFailed(false); }} />
        <span className="min-w-0 break-all text-muted-foreground">{timeZone}</span>
        <DepartureButton key={consentKey(row, time, timeZone, recovery?.requestId)} row={row}
          daily={{ time, timeZone }} disabled={(!row.canSchedule && !replacing) || busy || !time} submit={() => submit('create')} />
      </>}
    </div>
    {failed && !receipt && <div role="alert">{t('agsdl.inbox.server.scheduleFailed')}</div>}
  </>;
}

function MandateControl({ row, actions, expanded }: { row: DeploymentRow; actions: ServerActions; expanded?: boolean }) {
  const { t } = useAgsdlTranslation();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [failure, setFailure] = useState<'receipt' | 'revoke' | 'resend'>();
  const receipt = row.canReadRevocationReceipt;
  const resend = row.revocationRetryId && actions.resend;
  const link = departureLink;

  async function submit(command: 'receipt' | 'revoke' | 'resend') {
    if (submitting.current) return;
    submitting.current = true;
    setConfirming(false);
    setBusy(true);
    setFailure(undefined);
    try {
      if (!await actions[command]?.(row)) setFailure(command);
    } catch {
      setFailure(command);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  if (confirming && (row.canRevoke || resend)) return <div className="mt-1 w-full space-y-1">
    {row.activeRun && <p className="break-words font-medium">{t('agsdl.inbox.server.continuingRun', { name: row.activeRun.label })}</p>}
    <p>{t('agsdl.inbox.server.revokeEffect')}</p>
    <div className="flex flex-wrap gap-x-3">
      <button type="button" className={link} onClick={() => setConfirming(false)}>{t('agsdl.cancel')}</button>
      <button type="button" className={link + ' text-destructive'} onClick={() => void submit(resend ? 'resend' : 'revoke')}>
        {t('agsdl.inbox.server.confirmRevoke')}
      </button>
    </div>
  </div>;

  return <>
    {resend && <span role="status">{t('agsdl.inbox.server.missingRevocation')}</span>}
    <button type="button" className={link} disabled={busy}
      onClick={() => receipt ? void submit('receipt') : setConfirming(true)}>
      {receipt ? t('agsdl.inbox.server.revocationReceipt') : t('agsdl.inbox.server.revoke')}
    </button>
    {resend && <button type="button" className={link} disabled={busy} onClick={() => setConfirming(true)}>
      {t('agsdl.inbox.server.resendRevocation')}
    </button>}
    {expanded && !receipt && <p className="mt-1 text-xs text-muted-foreground">{t('agsdl.inbox.server.panel.retirement')}</p>}
    {failure && !resend && (!receipt || failure === 'receipt') && <div role="alert">
      {receipt ? t('agsdl.inbox.server.receiptUnavailable') : t('agsdl.inbox.server.revokeFailed')}
    </div>}
  </>;
}

function ManualLaunch({ row, actions, focusRun, primary }: { primary?: boolean; row: DeploymentRow; actions: ServerActions; focusRun?: () => void }) {
  const { t } = useAgsdlTranslation();
  const receipt = row.canReadLaunchReceipt;
  const status = row.launch;
  return <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
    {status && <span role="status" className="min-w-0 break-words">
      {t(`agsdl.inbox.server.launchStatus.${status.state}`)}
      {status.runId && <> · {focusRun
        ? <button type="button" className={departureLink + ' break-all'} onClick={focusRun}>
            {primary ? t('agsdl.inbox.server.detail.open') : status.runId}
          </button>
        : <span className="break-all">{status.runId}</span>}</>}
    </span>}
    {receipt
      ? <button type="button" className={departureLink} onClick={() => void actions.launchReceipt(row)}>
          {t('agsdl.inbox.server.launchReceipt')}
        </button>
      : (row.canLaunch || row.preparingLaunch) && <DepartureButton primary={primary} disabled={!row.canLaunch} key={consentKey(row)} row={row} submit={() => actions.launch(row)} />}
  </div>;
}

function LifecycleControl({ row, change, expanded }: {
  row: DeploymentRow; change: NonNullable<ServerActions['changeDeployment']>; expanded?: boolean;
}) {
  const { t } = useAgsdlTranslation();
  const command = row.canReadLifecycleReceipt ? 'receipt' : row.canResendLifecycle ? 'resend' : undefined;
  return <div className={expanded ? 'space-y-3' : 'mt-1 flex flex-wrap items-center gap-x-3 gap-y-1'}>
    {row.lifecycle && <span role="status">
      {t(`agsdl.inbox.server.lifecycle.${row.lifecycle.operation.split('.')[1]}`)} · {t(`agsdl.inbox.server.lifecycle.${row.lifecycle.state}`)}
    </span>}
    {command && <button type="button" className={departureLink} onClick={() => void change(row, command)}>
      {t(command === 'receipt' ? 'agsdl.inbox.server.checkReceipt' : 'agsdl.inbox.server.lifecycle.resend')}
    </button>}
    {row.lifecycleActions.map(operation => {
      const name = operation.split('.')[1];
      const effect = t(`agsdl.inbox.server.lifecycle.${name}Effect`);
      const button = <button key={operation} type="button" className={departureLink} title={effect}
        onClick={() => void change(row, operation)}>{t(`agsdl.inbox.server.lifecycle.${name}`)}</button>;
      return expanded ? <div key={operation}>
        {button}
        <p className="text-xs text-muted-foreground">{effect}</p>
      </div> : button;
    })}
  </div>;
}

function RunControl({ row, actions, expanded }: { expanded?: boolean; row: Exclude<OperateServerRow, DeploymentRow>; actions: ServerActions }) {
  const { t } = useAgsdlTranslation();
  const [text, setText] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const link = expanded ? departureLink + ' py-1' : departureLink;
  const status = row.control;
  const message = serverControlMessage(status);
  const canStop = row.kind === 'run' && row.canStop && actions.stop;
  const respond = row.kind === 'request' && (row.canApprove || row.canRespond) && actions.answer;
  // Every reading of the inventory takes the commands away for a moment. Keep the
  // field of the person who is typing, without letting the answer leave.
  const waiting = drafting && row.offline && row.kind === 'request' && row.reason === 'question';
  if (!status && !canStop && !respond && !waiting) return null;
  return <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
    {message && <span role="status">{t(`agsdl.inbox.server.control.${message}`)}</span>}
    {row.canReadControl && actions.controlReceipt && <button type="button" className={link}
      onClick={() => void actions.controlReceipt?.(row)}>{t('agsdl.inbox.server.checkReceipt')}</button>}
    {row.kind === 'run' && canStop && (confirm ? <>
      <span>{t('agsdl.inbox.server.control.stopEffect')}</span>
      <button type="button" className={link} onClick={() => setConfirm(false)}>{t('agsdl.cancel')}</button>
      <button type="button" className={link + ' text-destructive'} onClick={() => void canStop(row)}>
        {t('agsdl.inbox.server.control.confirmStop')}
      </button>
    </> : <button type="button" className={link} onClick={() => setConfirm(true)}>
      {t('agsdl.inbox.server.control.stop')}
    </button>)}
    {row.kind === 'request' && (respond || waiting) && <>
      {visiblePrompt(row.title) ? row.canRespond || waiting ? <>
        <Input autoComplete="off" aria-label={t('agsdl.inbox.server.control.reply')} value={text}
          placeholder={expanded ? t('agsdl.inbox.server.control.reply') : undefined}
          className={expanded ? "h-9 min-w-32 flex-1 text-sm" : "h-7 min-w-24 flex-1 px-1.5 text-xs"} onFocus={() => setDrafting(true)}
          onChange={event => { setDrafting(true); setText(event.target.value); }} />
        <button type="button" className={link} disabled={!respond || !validAnswerText(text)}
          onClick={() => respond && void respond(row, { kind: 'text', text })}>{t('agsdl.inbox.server.control.send')}</button>
        {text.trim() && !validAnswerText(text) && <span role="alert">{t('agsdl.inbox.server.control.limit')}</span>}
      </> : <button type="button" className={link} onClick={() => respond && void respond(row, { kind: 'accept' })}>
        {t('agsdl.inbox.server.control.accept')}
      </button> : <span>{t('agsdl.inbox.server.control.incomplete')}</span>}
      <button type="button" className={link} disabled={!respond}
        onClick={() => respond && void respond(row, { kind: row.reason === 'question' ? 'decline' : 'refuse' })}>
        {t(row.reason === 'question' ? 'agsdl.inbox.server.control.decline' : 'agsdl.inbox.server.control.refuse')}
      </button>
    </>}
  </div>;
}

function scheduleTitle({ departure }: DeploymentRow) {
  if (departure === 'held') return 'agsdl.inbox.server.panel.retained';
  return departure === 'next' ? 'agsdl.inbox.server.next' : 'agsdl.inbox.server.panel.lastSchedule';
}

function DeploymentDetails({ row, actions, visibleRun }: {
  row: DeploymentRow; actions: ServerActions; visibleRun?: VisibleRun;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const history = row.departureHistory ?? [];
  const [missed] = history;
  const showHistory = missed && (history.length > 1 || missed.blockingRunId || missed.firstDueAtMs !== missed.dueAtMs);
  const needsSettings = missed && ['connection_reauth', 'connection_missing', 'model_unavailable', 'mcp_unavailable'].includes(missed.reason);
  return <div data-operate-server="deployment" className="min-w-0 space-y-4 text-sm [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span role="status">{[row.state === 'suspended' && t('agsdl.inbox.server.suspended'),
        t(`agsdl.inbox.server.${row.mandate}`)].filter(Boolean).join(' · ')}</span>
      {(row.canLaunch || row.preparingLaunch || row.launch) && <ManualLaunch primary row={row} actions={actions}
        focusRun={row.launch?.runId ? visibleRun?.(row.launch.runId)?.focus : undefined} />}
    </div>
    {(row.lastResult || missed || row.schedule) && <dl className="grid gap-3 rounded-md border border-border px-3 py-2.5">
      {row.lastResult && <div>
        <dt className="text-xs text-muted-foreground">{t('agsdl.inbox.server.panel.lastResult')}</dt>
        <dd>{t(`agsdl.inbox.status.${row.lastResult}`)}</dd>
      </div>}
      {missed && <div>
        <dt className="text-xs text-muted-foreground">{t('agsdl.inbox.server.panel.missed')} · {new Date(missed.dueAtMs).toLocaleString(i18n.resolvedLanguage, { timeZoneName: 'short' })}</dt>
        <dd className="flex flex-wrap items-baseline gap-x-2">
          {t(`agsdl.inbox.server.departures.${missed.reason}`)}
          {needsSettings && <button type="button" className={departureLink} onClick={() => useAppStore.getState().openSettings('pilot')}>
            {t('settings.pilot.openSettings', { ns: 'translation' })}
          </button>}
        </dd>
      </div>}
      {row.schedule && <div>
        <dt className="text-xs text-muted-foreground">{t(scheduleTitle(row))}</dt>
        <dd>{serverScheduleStamp(row.schedule, i18n.resolvedLanguage, row.departure === 'held' ? 'held' : 'full')}</dd>
      </div>}
    </dl>}
    {showHistory && <OperateDepartures entries={history} visibleRun={visibleRun} />}
    {(row.canSchedule || row.preparingSchedule || row.canReadScheduleReceipt) &&
      <DailySchedule row={row} actions={actions} />}
    {actions.changeDeployment && (row.lifecycle || row.lifecycleActions.length > 0) &&
      <LifecycleControl row={row} change={actions.changeDeployment} expanded />}
    {(row.canRevoke || row.canReadRevocationReceipt) && <div className="flex flex-wrap items-center gap-x-3 border-t border-border pt-3">
      <MandateControl key={consentKey(row, row.activeRun?.id, row.revocationRetryId)} row={row} actions={actions} expanded />
    </div>}
  </div>;
}

export function OperateServerRowView({ row, actions, visibleRun, expanded = false }: {
  expanded?: boolean;
  row: OperateServerRow; actions?: ServerActions; visibleRun?: VisibleRun;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const detail = [];
  if (row.kind === 'deployment') {
    if (expanded && actions) return <DeploymentDetails row={row} actions={actions} visibleRun={visibleRun} />;
    if (row.state === 'suspended') detail.push(t('agsdl.inbox.server.suspended'));
    detail.push(t(`agsdl.inbox.server.${row.mandate}`));
    if (row.lastResult) detail.push(t(`agsdl.inbox.status.${row.lastResult}`));
    if (row.schedule) {
      const next = serverScheduleStamp(row.schedule, i18n.resolvedLanguage, 'full');
      detail.push(`${t(scheduleTitle(row))} ${next}`);
    }
  } else if (row.kind === 'request') {
    if (row.title === null) detail.push(t(`agsdl.inbox.untitled.${row.reason}`));
    else detail.push(t(`agsdl.inbox.reason.${row.reason}`), row.title);
  } else if (row.kind === 'run') {
    detail.push(t(`agsdl.inbox.status.${row.status}`), row.reportSummary);
  }
  const questionFirst = expanded && row.kind === 'request' && !!actions?.readDetail && row.canReadDetail;
  const reader = actions?.readDetail && (row.kind === 'run' || row.kind === 'request') &&
    <OperateRunDetail row={row} read={actions.readDetail} expanded={expanded}
      key={`${row.binding.session_id}:${row.binding.generation}`} />;
  const context = [row.serverLabel, row.offline && !row.refreshing && t('agsdl.inbox.server.offline'),
    new Date(row.observedAtMs).toLocaleString(i18n.resolvedLanguage)];
  return <div data-operate-server={row.kind} id={row.kind === 'run' ? row.key : undefined}
    tabIndex={row.kind === 'run' ? -1 : undefined} className={expanded ? "min-w-0 space-y-4 text-sm [overflow-wrap:anywhere]" : "min-w-0 px-3 py-1.5 text-xs"}>
    {!expanded && <div className="truncate font-medium">{row.label}{row.kind === 'deployment' && ` · v${row.version}`}</div>}
    {questionFirst && reader}
    {expanded && row.kind === 'run' && row.reportSummary && (!actions?.readDetail || !row.canReadDetail) &&
      <div className="space-y-1">
        <h3 className="font-semibold">{t('agsdl.inbox.server.reader.summary')}</h3>
        <p className="whitespace-pre-wrap">{row.reportSummary}</p>
      </div>}
    {(!expanded || (row.kind === 'request' && !questionFirst)) && <div className="flex flex-wrap gap-x-2 break-words">
      <span className="min-w-0 whitespace-pre-wrap" role={row.kind === 'deployment' ? 'status' : undefined}>{detail.filter(Boolean).join(' · ')}</span>
      {actions && row.kind === 'deployment' && (row.canRevoke || row.canReadRevocationReceipt) &&
        <MandateControl key={consentKey(row, row.activeRun?.id, row.revocationRetryId)} row={row} actions={actions} />}
    </div>}
    {!expanded && <div className="text-[11px] text-muted-foreground">{context.filter(Boolean).join(' · ')}</div>}
    {actions && row.kind !== 'deployment' && <RunControl row={row} actions={actions} expanded={expanded}
      key={JSON.stringify([row.key, row.binding.session_id, row.binding.generation, row.control?.operation_id,
        row.kind === 'request' ? row.title : row.offline])} />}
    {row.kind === 'deployment' && row.departureHistory &&
      <OperateDepartures entries={row.departureHistory} visibleRun={visibleRun} />}
    {!questionFirst && reader}
    {actions && row.kind === 'deployment' && (row.canLaunch || row.preparingLaunch || row.launch) &&
      <ManualLaunch row={row} actions={actions} focusRun={row.launch?.runId ? visibleRun?.(row.launch.runId)?.focus : undefined} />}
    {actions?.changeDeployment && row.kind === 'deployment' && (row.lifecycle || row.lifecycleActions.length > 0) &&
      <LifecycleControl row={row} change={actions.changeDeployment} />}
    {actions && row.kind === 'deployment' && (row.canSchedule || row.preparingSchedule || row.canReadScheduleReceipt) &&
      <DailySchedule row={row} actions={actions} />}
  </div>;
}
