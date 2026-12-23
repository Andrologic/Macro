import { useState } from 'react';
import { localDailyTiming } from '../../services/operateSchedules';
import type { createOperateServerInboxStore } from '../../stores/operateServerInboxStore';
import { Input } from '../ui/Input';
import type { OperateServerRow } from '../../services/operateServerInbox';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

type Stream = ReturnType<ReturnType<typeof createOperateServerInboxStore>['connect']>;
export type ServerActions = Pick<Stream, 'createDaily' | 'scheduleReceipt' | 'launch' | 'launchReceipt' | 'revoke' | 'receipt'>;
type DeploymentRow = Extract<OperateServerRow, { kind: 'deployment' }>;

function DailySchedule({ row, actions }: { row: DeploymentRow; actions: ServerActions }) {
  const { t } = useAgsdlTranslation();
  const [time, setTime] = useState('08:00');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const receipt = row.canReadScheduleReceipt;

  async function submit() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      if (receipt) {
        await actions.scheduleReceipt(row);
      } else {
        const [hour, minute] = time.split(':').map(Number);
        const timing = localDailyTiming(hour, minute);
        if (!timing || !await actions.createDaily(row, timing)) setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className="mt-1 flex flex-wrap items-center gap-2">
      {receipt
        ? <span role="status">{t('agsdl.inbox.server.unconfirmed')}</span>
        : <><Input type="time" aria-label={t('agsdl.inbox.server.localTime')} title={t('agsdl.inbox.server.localTime')}
            value={time} disabled={busy}
            className="h-7 w-28 px-1.5 text-xs dark:[color-scheme:dark]" onChange={event => { setTime(event.target.value); setFailed(false); }} />
          <span className="min-w-0 break-all text-muted-foreground">{Intl.DateTimeFormat().resolvedOptions().timeZone}</span></>}
      <button type="button" className="text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-current disabled:opacity-50"
        disabled={busy || (!receipt && !time)} onClick={() => void submit()}>
        {receipt ? t('agsdl.inbox.server.checkReceipt') : t('agsdl.inbox.server.daily')}
      </button>
    </div>
    {failed && !receipt && <div role="alert">{t('agsdl.inbox.server.scheduleFailed')}</div>}
  </>;
}

function MandateControl({ row, actions }: { row: DeploymentRow; actions: ServerActions }) {
  const { t } = useAgsdlTranslation();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<'receipt' | 'revoke'>();
  const receipt = row.canReadRevocationReceipt;
  const link = 'underline underline-offset-2 disabled:opacity-50';

  async function submit() {
    if (busy) return;
    const command = receipt ? 'receipt' : 'revoke';
    setConfirming(false);
    setBusy(true);
    setFailure(undefined);
    try {
      if (!await actions[command](row)) setFailure(command);
    } catch {
      setFailure(command);
    } finally {
      setBusy(false);
    }
  }

  if (confirming && row.canRevoke) return <div className="mt-1 w-full space-y-1">
    <p>{t('agsdl.inbox.server.revokeEffect')}</p>
    <div className="flex flex-wrap gap-x-3">
      <button type="button" className={link} onClick={() => setConfirming(false)}>{t('agsdl.cancel')}</button>
      <button type="button" className={link + ' text-destructive'} onClick={() => void submit()}>
        {t('agsdl.inbox.server.confirmRevoke')}
      </button>
    </div>
  </div>;

  return <>
    <button type="button" className={link} disabled={busy}
      onClick={() => receipt ? void submit() : setConfirming(true)}>
      {receipt ? t('agsdl.inbox.server.revocationReceipt') : t('agsdl.inbox.server.revoke')}
    </button>
    {failure && !(receipt && failure === 'revoke') && <div role="alert">
      {receipt ? t('agsdl.inbox.server.receiptUnavailable') : t('agsdl.inbox.server.revokeFailed')}
    </div>}
  </>;
}

function ManualLaunch({ row, actions, focusRun }: { row: DeploymentRow; actions: ServerActions; focusRun?: () => void }) {
  const { t } = useAgsdlTranslation();
  const receipt = row.canReadLaunchReceipt;
  const status = row.launch;
  return <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
    {status && <span role="status" className="min-w-0 break-words">
      {t(`agsdl.inbox.server.launchStatus.${status.state}`)}
      {status.runId && <> · {focusRun
        ? <button type="button" className="break-all underline underline-offset-2" onClick={focusRun}>{status.runId}</button>
        : <span className="break-all">{status.runId}</span>}</>}
    </span>}
    {(receipt || row.canLaunch) && <button type="button"
      className="text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-current"
      onClick={() => void (receipt ? actions.launchReceipt(row) : actions.launch(row))}>
      {receipt ? t('agsdl.inbox.server.launchReceipt') : t('agsdl.inbox.server.launchNow')}
    </button>}
  </div>;
}

export function OperateServerRowView({ row, actions, focusRun }: {
  row: OperateServerRow; actions?: ServerActions; focusRun?: () => void;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const stamp = (ms: number, timeZone?: string) => new Date(ms).toLocaleString(i18n.resolvedLanguage, { timeZone });
  const detail = [];
  if (row.kind === 'deployment') {
    if (row.state === 'suspended') detail.push(t('agsdl.inbox.server.suspended'));
    detail.push(t(`agsdl.inbox.server.${row.mandate}`));
    if (row.lastResult) detail.push(t(`agsdl.inbox.status.${row.lastResult}`));
    if (row.schedule) {
      const { nextAtMs, timeZone } = row.schedule;
      let next;
      try {
        next = `${stamp(nextAtMs, timeZone)} (${timeZone})`;
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        next = `${stamp(nextAtMs, 'UTC')} UTC (${timeZone})`;
      }
      detail.push(`${t('agsdl.inbox.server.next')} ${next}`);
    }
  } else if (row.kind === 'request') {
    if (row.title === null) detail.push(t(`agsdl.inbox.untitled.${row.reason}`));
    else detail.push(t(`agsdl.inbox.reason.${row.reason}`), row.title);
  } else {
    detail.push(t(`agsdl.inbox.status.${row.status}`), row.reportSummary);
  }
  const context = [row.serverLabel, row.offline && t('agsdl.inbox.server.offline'), stamp(row.observedAtMs)];
  return <div data-operate-server={row.kind} id={row.kind === 'run' ? row.key : undefined}
    tabIndex={row.kind === 'run' ? -1 : undefined} className="min-w-0 px-3 py-1.5 text-xs">
    <div className="truncate font-medium">{row.label}{row.kind === 'deployment' && ` · v${row.version}`}</div>
    <div className="flex flex-wrap gap-x-2 break-words">
      <span className="min-w-0" role={row.kind === 'deployment' ? 'status' : undefined}>{detail.filter(Boolean).join(' · ')}</span>
      {actions && row.kind === 'deployment' && (row.canRevoke || row.canReadRevocationReceipt) &&
        <MandateControl row={row} actions={actions} />}
    </div>
    <div className="text-[11px] text-muted-foreground">{context.filter(Boolean).join(' · ')}</div>
    {actions && row.kind === 'deployment' && (row.canLaunch || row.launch) &&
      <ManualLaunch row={row} actions={actions} focusRun={focusRun} />}
    {actions && row.kind === 'deployment' && (row.canSchedule || row.canReadScheduleReceipt) &&
      <DailySchedule row={row} actions={actions} />}
  </div>;
}
