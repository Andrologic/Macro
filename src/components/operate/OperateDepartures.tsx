import type { Departure } from '../../services/operateServerInbox';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

export type VisibleRun = (id: string) => { label: string; focus: () => void } | undefined;

export function OperateDepartures({ entries, visibleRun }: {
  entries: readonly Departure[];
  visibleRun?: VisibleRun;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const stamp = (ms: number) => <time dateTime={new Date(ms).toISOString()}>
    {new Date(ms).toLocaleString(i18n.resolvedLanguage, { timeZoneName: 'short' })}
  </time>;
  return <details className="mt-1">
    <summary className="cursor-pointer">{t('agsdl.inbox.server.departures.title')}</summary>
    <ul className="mt-1 space-y-1">
      {entries.map(({ firstDueAtMs, dueAtMs, reason, blockingRunId }, index) => {
        const run = blockingRunId && visibleRun?.(blockingRunId);
        return <li key={index} className="break-words">
          <div className="text-muted-foreground">{stamp(firstDueAtMs)}{firstDueAtMs !== dueAtMs && <> – {stamp(dueAtMs)}</>}</div>
          {t(`agsdl.inbox.server.departures.${reason}`)}
          {run && <> · <button type="button" className="underline underline-offset-2" onClick={run.focus}>
            {t('agsdl.inbox.server.departures.view', { name: run.label })}
          </button></>}
        </li>;
      })}
    </ul>
  </details>;
}
