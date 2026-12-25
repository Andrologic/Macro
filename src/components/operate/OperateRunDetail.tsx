import { useEffect, useRef, useState } from 'react';
import { appendDetail, type DetailCursor, type DetailPart, type DetailResult, type DetailRow } from '../../services/operateRunDetail';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

export type ReadDetail = (row: DetailRow, cursor: DetailCursor | null) => Promise<DetailResult>;
type Notice = Exclude<DetailResult['state'], 'ready'>;

const link = 'underline underline-offset-2 disabled:opacity-50';

/** Whole report and threads of a server run, or the thread of a request. The text
 * comes from the agents: it is shown as is, so it can neither load nor open anything.
 * It only lives in this view, and leaves with the row or with the access. */
export function OperateRunDetail(props: { row: DetailRow; read: ReadDetail }) {
  // Unmount the reader when access disappears, including while a page is in flight.
  return props.row.canReadDetail ? <DetailReader {...props} /> : null;
}

function DetailReader({ row, read }: { row: DetailRow; read: ReadDetail }) {
  const { t, i18n } = useAgsdlTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [parts, setParts] = useState<DetailPart[] | null>(null);
  const [next, setNext] = useState<DetailCursor | null>(null);
  const [notice, setNotice] = useState<Notice>();
  const latest = useRef(0);
  const status = row.kind === 'run' ? row.status : undefined;
  const shown = useRef(status);

  async function load(cursor: DetailCursor | null) {
    const turn = ++latest.current;
    setBusy(true);
    setNotice(undefined);
    let result = await read(row, cursor);
    const changed = !!cursor && result.state === 'changed';
    // Never join two versions of the content.
    if (changed && turn === latest.current) result = await read(row, cursor = null);
    if (turn !== latest.current) return;
    setBusy(false);
    if (result.state === 'ready') {
      const { page } = result;
      setParts(prior => appendDetail(cursor && prior ? prior : [], page));
      setNext(page.next);
      if (changed) setNotice('changed');
      return;
    }
    if (result.state !== 'failed') {
      setParts(null);
      setNext(null);
    }
    setNotice(result.state);
  }

  function close() {
    latest.current++;
    setOpen(false);
    setBusy(false);
    setParts(null);
    setNext(null);
    setNotice(undefined);
  }

  useEffect(() => () => { latest.current++; }, []);
  // The report exists once the run is over.
  useEffect(() => {
    if (shown.current === status) return;
    shown.current = status;
    if (open) void load(null);
  });

  const stamp = (ms: number) => new Date(ms).toLocaleString(i18n.resolvedLanguage);
  const threads = [...new Set(parts?.flatMap(part => part.request?.threadIds ?? []))];
  const label = t(row.kind === 'run' ? 'agsdl.inbox.server.detail.open' : 'agsdl.inbox.server.detail.openThread');
  if (!open) return <button type="button" className={`mt-1 ${link}`} aria-expanded={false} disabled={row.offline}
        onClick={() => { shown.current = status; setOpen(true); void load(null); }}>{label}</button>;

  return <section aria-label={label} aria-busy={busy} className="mt-1 border-t border-border pt-1">
    <div className="flex flex-wrap gap-x-3">
      <button type="button" className={link} aria-expanded onClick={close}>{t('agsdl.inbox.server.detail.close')}</button>
      <button type="button" className={link} disabled={busy || row.offline} onClick={() => void load(null)}>
        {t('agsdl.inbox.server.detail.refresh')}
      </button>
      {busy && <span role="status">{t('agsdl.inbox.server.detail.loading')}</span>}
    </div>
    {notice && <p role="alert">{t(`agsdl.inbox.server.detail.${notice}`)}</p>}
    {parts?.length === 0 && <p>{t('agsdl.inbox.server.detail.empty')}</p>}
    {!!parts?.length && <div tabIndex={0} role="group" aria-label={label} className="mt-1 max-h-96 space-y-1.5 overflow-y-auto">
      {parts.map(({ index, request, section, text, redacted }) => <div key={index}>
        {section === 'report' && <h4 className="font-medium">{t('agsdl.inbox.server.detail.report')}</h4>}
        {request && section === 'prompt' && <h4 className="font-medium">
          {[row.kind === 'run' && request.threadIds.map(id => t('agsdl.inbox.server.detail.thread', { number: threads.indexOf(id) + 1 })).join(', '),
            t(`agsdl.inbox.reason.${request.kind}`), t(`agsdl.inbox.server.detail.state.${request.state}`),
            request.outcome && t(`agsdl.inbox.server.detail.outcome.${request.outcome}`),
            stamp(request.closedAtMs ?? request.openedAtMs)].filter(Boolean).join(' · ')}
        </h4>}
        {section !== 'report' && section !== 'prompt' &&
          <div className="text-muted-foreground">{t(`agsdl.inbox.server.detail.section.${section}`)}</div>}
        {text ? <div className="whitespace-pre-wrap break-words">{text}</div>
          : <p className="text-muted-foreground">{t('agsdl.inbox.server.detail.noText')}</p>}
        {redacted && <p className="text-muted-foreground">{t('agsdl.inbox.server.detail.redacted')}</p>}
        {request?.withheld && section === 'prompt' && <p className="text-muted-foreground">{t('agsdl.inbox.server.detail.withheld')}</p>}
      </div>)}
      {next && <button type="button" className={link} disabled={busy || row.offline} onClick={() => void load(next)}>
        {t('agsdl.inbox.server.detail.more')}
      </button>}
    </div>}
  </section>;
}
