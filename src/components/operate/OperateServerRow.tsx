import { useState } from 'react';
import { localDailyTiming } from '../../services/operateSchedules';
import type { createOperateServerInboxStore } from '../../stores/operateServerInboxStore';
import { Input } from '../ui/Input';
import type { OperateServerRow } from '../../services/operateServerInbox';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

type Stream = ReturnType<ReturnType<typeof createOperateServerInboxStore>['connect']>;
export type ServerScheduleActions = Pick<Stream, 'createDaily' | 'scheduleReceipt'>;
type DeploymentRow = Extract<OperateServerRow, { kind: 'deployment' }>;

function DailySchedule({ row, actions }: { row: DeploymentRow; actions: ServerScheduleActions }) {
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
        : <Input type="time" aria-label={t('agsdl.inbox.server.localTime')} title={t('agsdl.inbox.server.localTime')}
            value={time} disabled={busy}
            className="h-7 w-28 px-1.5 text-xs dark:[color-scheme:dark]" onChange={event => { setTime(event.target.value); setFailed(false); }} />}
      <button type="button" className="text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-current disabled:opacity-50"
        disabled={busy || (!receipt && !time)} onClick={() => void submit()}>
        {receipt ? t('agsdl.inbox.server.checkReceipt') : t('agsdl.inbox.server.daily')}
      </button>
    </div>
    {failed && !receipt && <div role="alert">{t('agsdl.inbox.server.scheduleFailed')}</div>}
  </>;
}

export function OperateServerRowView({ row, actions }: { row: OperateServerRow; actions?: ServerScheduleActions }) {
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
    detail.push(t(`agsdl.inbox.reason.${row.reason}`), row.title);
  } else {
    detail.push(t(`agsdl.inbox.status.${row.status}`), row.reportSummary);
  }
  const context = [row.serverLabel, row.offline && t('agsdl.inbox.server.offline'), stamp(row.observedAtMs)];
  return <div data-operate-server={row.kind} className="min-w-0 px-3 py-1.5 text-xs">
    <div className="truncate font-medium">{row.label}{row.kind === 'deployment' && ` · v${row.version}`}</div>
    <div className="break-words">{detail.filter(Boolean).join(' · ')}</div>
    <div className="text-[11px] text-muted-foreground">{context.filter(Boolean).join(' · ')}</div>
    {actions && row.kind === 'deployment' && (row.canSchedule || row.canReadScheduleReceipt) &&
      <DailySchedule key={JSON.stringify([row.binding.session_id, row.binding.generation, row.revision, row.mandateId, row.mandateRevision])}
        row={row} actions={actions} />}
  </div>;
}
