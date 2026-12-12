import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OperateBrowserSession } from '../../services/operateBrowserSession';
import { watchPreviewDiagnostics } from '../../services/operatePreviewDiagnostics';
import type { DiagnosticKind, PreviewReport } from '../../services/tauriIpc';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';

export default function OperatePreviewDiagnostics({ session, location, close }: {
  session: OperateBrowserSession;
  location: string;
  close: (failed: boolean) => void;
}) {
  const { t } = useTranslation();
  const [report, setReport] = useState<PreviewReport>();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => watchPreviewDiagnostics(session, location, setReport, close), [session, location, close]);
  const labels: Record<DiagnosticKind, string> = {
    warn: 'console.warn', error: 'console.error',
    exception: t('implement.operatePanel.exception'),
    rejection: t('implement.operatePanel.rejection'),
    resource: t('implement.operatePanel.resource'),
  };
  const publish = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      setCopyFailed(false);
      setCopied(true);
    } catch { setCopyFailed(true); }
  };
  return <section className="max-h-[45%] shrink-0 space-y-2 overflow-auto border-b border-border bg-muted/25 px-3 py-2 text-xs">
    <div className="flex items-center gap-1">
      <Icon name="terminal" size={14} />
      <strong className="min-w-0 flex-1 truncate">{t('implement.operatePanel.diagnostic')}</strong>
      <PanelHeaderIconButton icon={copied ? 'check' : 'copy'} label={t('implement.operatePanel.copyReport')}
        disabled={!report} onClick={() => void publish()} />
      <button type="button" className="inline-flex h-7 items-center gap-1 rounded px-2 hover:bg-accent"
        onClick={() => close(false)}><Icon name="square" size={12} />{t('implement.operatePanel.stopTool')}</button>
    </div>
    <p className="leading-relaxed text-muted-foreground">{t('implement.operatePanel.diagnosticHint')}</p>
    {copyFailed && <p role="alert" className="text-destructive">{t('implement.operatePanel.copyReportFailed')}</p>}
    {report ? <>
      {report.readyMs > 0 && <p className="tabular-nums">{t('implement.operatePanel.loadTimings', {
        response: report.responseMs, ready: report.readyMs,
      })}</p>}
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-x-3 gap-y-1">
        {(Object.keys(labels) as DiagnosticKind[]).map(kind => <div key={kind} className="flex justify-between gap-1">
          <dt className="text-muted-foreground">{labels[kind]}</dt>
          <dd className="font-mono font-semibold">{report.counts[kind]}</dd>
        </div>)}
      </dl>
      {report.events.length > 0 && <ol className="max-h-24 overflow-auto border-t border-border pt-1.5 font-mono text-[11px]">
        {report.events.slice().reverse().map((entry, index) => <li className="flex flex-wrap gap-x-3" key={index}>
          <span className="text-muted-foreground">+{entry.at} ms</span>
          <span>{labels[entry.kind]}</span>
          {entry.line > 0 && <span>{entry.line}:{entry.column}</span>}
        </li>)}
      </ol>}
    </> : <p>{t('common.loading')}</p>}
  </section>;
}
