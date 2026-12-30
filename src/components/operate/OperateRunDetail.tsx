import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { isFinishedOperateRun } from '../../services/operateInboxModel';
import { appendDetail, type DetailCursor, type DetailPart, type DetailResult, type DetailRow } from '../../services/operateRunDetail';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

export type ReadDetail = (row: DetailRow, cursor: DetailCursor | null) => Promise<DetailResult>;
type ReaderProps = { row: DetailRow; read: ReadDetail; expanded?: boolean };
type Notice = Exclude<DetailResult['state'], 'ready'>;

const link = 'underline underline-offset-2 disabled:opacity-50';

/** Whole report and threads of a server run, or the thread of a request. The text
 * comes from the agents: it is shown as is, so it can neither load nor open anything.
 * It only lives in this view, and leaves with the row or with the access. */
export function OperateRunDetail(props: ReaderProps) {
  const { t } = useAgsdlTranslation();
  const { row, expanded } = props;
  // The store issues a fresh binding for each connection, even if the rights
  // generation is unchanged. Never reuse pages or a cursor across connections.
  const [scope, setScope] = useState({ binding: row.binding, version: 0 });
  if (scope.binding !== row.binding) setScope({ binding: row.binding, version: scope.version + 1 });
  if (!row.canReadDetail) return expanded
    ? <p role="status" className="text-sm text-muted-foreground">{t('agsdl.inbox.server.reader.unavailable')}</p> : null;
  return <DetailReader key={JSON.stringify([scope.version, row.key, !!expanded])} {...props} />;
}

function DetailReader({ row, read, expanded = false }: ReaderProps) {
  const { t, i18n } = useAgsdlTranslation();
  const [open, setOpen] = useState(expanded);
  const [busy, setBusy] = useState(expanded && !row.offline);
  const [parts, setParts] = useState<DetailPart[] | null>(null);
  const [next, setNext] = useState<DetailCursor | null>(null);
  const [notice, setNotice] = useState<Notice>();
  const latest = useRef(0);
  const status = row.kind === 'run' ? row.status : undefined;
  const shown = useRef(status);
  const linkStyle = expanded ? `${link} min-h-8 font-medium` : link;

  async function load(cursor: DetailCursor | null) {
    const turn = ++latest.current;
    setBusy(true);
    setNotice(undefined);
    const pageAt = (position: DetailCursor | null) => read(row, position).catch((): DetailResult => ({ state: 'failed' }));
    let result = await pageAt(cursor);
    const changed = !!cursor && result.state === 'changed';
    // Never join two versions of the content.
    if (changed && turn === latest.current) {
      setParts(null);
      setNext(null);
      cursor = null;
      result = await pageAt(null);
    }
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

  const invalidate = () => { latest.current++; };

  function close() {
    invalidate();
    setOpen(false);
    setBusy(false);
    setParts(null);
    setNext(null);
    setNotice(undefined);
  }

  const synchronize = useEffectEvent(() => {
    if (row.offline) {
      setBusy(false);
      return;
    }
    // Inventory refreshes briefly mark a row offline. Keep pages already
    // loaded, including pagination, unless the run changed or a read failed.
    if (shown.current === status && (!expanded || (parts && notice !== 'failed'))) return;
    shown.current = status;
    void load(null);
  });
  useEffect(() => {
    if (!open) return;
    // Defer until after StrictMode's setup/cleanup probe. A retired reader
    // must not issue a request, append a late page or restart a stale cursor.
    let active = true;
    queueMicrotask(() => { if (active) synchronize(); });
    return () => { active = false; invalidate(); };
  }, [open, status, row.offline]);

  const stamp = (ms: number) => new Date(ms).toLocaleString(i18n.resolvedLanguage);
  const threads = [...new Set(parts?.flatMap(part => part.request?.threadIds ?? []))];
  const label = t(row.kind === 'run' ? 'agsdl.inbox.server.detail.open' : 'agsdl.inbox.server.detail.openThread');
  // The thread may be unavailable or paginated before the current question.
  // Keep the inventory prompt by the answer field until its own page arrives.
  const prompt = expanded && row.kind === 'request'
    && !parts?.some(part => part.section === 'prompt' && part.request?.id === row.requestId && part.text)
    && (row.title || t(`agsdl.inbox.untitled.${row.reason}`));
  if (!open) return <button type="button" className={`mt-1 ${link}`} aria-expanded={false} disabled={row.offline}
        onClick={() => { shown.current = status; setOpen(true); void load(null); }}>{label}</button>;

  return <section aria-label={label} aria-busy={busy} className={expanded ? 'w-full min-w-0 space-y-3 text-sm leading-6' : 'mt-1 border-t border-border pt-1'}>
    <div className="flex flex-wrap items-center gap-x-3">
      {!expanded && <button type="button" className={link} aria-expanded onClick={close}>{t('agsdl.inbox.server.detail.close')}</button>}
      <button type="button" className={linkStyle} disabled={busy || row.offline} onClick={() => void load(null)}>
        {t('agsdl.inbox.server.detail.refresh')}
      </button>
      {expanded && row.offline && !row.refreshing && <span role="status" className="text-muted-foreground">
        {t(parts?.length ? 'agsdl.inbox.server.reader.retained' : 'agsdl.inbox.server.reader.offline')}
      </span>}
      {busy && <span role="status">{t('agsdl.inbox.server.detail.loading')}</span>}
    </div>
    {notice && <p role="alert">{t(`agsdl.inbox.server.detail.${notice}`)}</p>}
    {parts?.length === 0 && <p>{t(expanded && status && !isFinishedOperateRun(status)
      ? 'agsdl.inbox.server.reader.pending' : 'agsdl.inbox.server.detail.empty')}</p>}
    {!!parts?.length && <div tabIndex={expanded ? undefined : 0} role="group" aria-label={label}
      className={expanded ? 'min-w-0 space-y-4 [overflow-wrap:anywhere]' : 'mt-1 max-h-96 space-y-1.5 overflow-y-auto'}>
      {parts.map(({ index, request, section, text, redacted }) => <div key={index} className={expanded ? 'space-y-1.5' : undefined}>
        {section === 'report' && <h4 className={expanded ? 'text-base font-semibold' : 'font-medium'}>{t('agsdl.inbox.server.detail.report')}</h4>}
        {request && section === 'prompt' && <h4 className={expanded ? 'border-t border-border pt-4 font-semibold' : 'font-medium'}>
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
      {next && <button type="button" className={linkStyle} disabled={busy || row.offline} onClick={() => void load(next)}>
        {t('agsdl.inbox.server.detail.more')}
      </button>}
    </div>}
    {prompt && <p className="whitespace-pre-wrap font-medium">{prompt}</p>}
  </section>;
}
