import type { OperateServerRow } from '../../services/operateServerInbox';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

/** Read-only until Connect supplies negotiated operations and confirmed receipts. */
export function OperateServerRowView({ row }: { row: OperateServerRow }) {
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
  </div>;
}
