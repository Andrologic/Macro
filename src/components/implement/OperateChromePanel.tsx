import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { linkOperateChrome, type ChromeState } from '../../services/operateChrome';
import { setupOperateChrome, type ChromeSetup, type ChromeSetupAction } from '../../services/tauriIpc';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { BrowserExcerptReview } from './BrowserExcerptReview';

const action = 'rounded-md border border-border bg-background px-2 py-1.5 text-xs hover:bg-accent disabled:opacity-50';

export default function OperateChromePanel({ task, taskTitle, label, close }: {
  task: string; taskTitle: string; label: string; close: () => void;
}) {
  const { t } = useTranslation();
  const [setup, setSetup] = useState<ChromeSetup>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copy, setCopy] = useState(false);
  const [installedNow, setInstalledNow] = useState(false);
  const [state, setState] = useState<ChromeState>({ phase: 'idle' });
  const connection = useRef<ReturnType<typeof linkOperateChrome> | null>(null);
  useEffect(() => {
    let active = true;
    void setupOperateChrome('status').then(status => { if (active) setSetup(status); }, () => { if (active) setError(true); });
    return () => {
      active = false;
      connection.current?.disconnect();
    };
  }, []);
  const configure = async (command: ChromeSetupAction) => {
    setBusy(true);
    setError(false);
    try {
      setSetup(await setupOperateChrome(command));
      setInstalledNow(command === 'install');
    } catch { setError(true); }
    finally { setBusy(false); }
  };
  const disconnect = () => {
    connection.current?.disconnect();
    setState({ phase: 'idle' });
    setCopy(false);
  };
  const linked = state.phase === 'connected';
  const canStart = state.phase === 'idle' || state.phase === 'closed' || state.phase === 'failed';
  return <section className="max-h-[65%] shrink-0 space-y-2 overflow-y-auto border-b border-border bg-muted/25 px-3 py-2 text-xs leading-relaxed">
    <div className="flex items-center gap-2">
      <strong className="min-w-0 flex-1 truncate">{t('implement.operatePanel.chromeLink')}</strong>
      <PanelHeaderIconButton className="size-6 border-transparent bg-transparent" icon="x" label={t('common.close')} onClick={close} />
    </div>
    <p className="line-clamp-2 break-words text-muted-foreground" title={taskTitle}>
      {t('implement.operatePanel.destinationTask')} · <bdi className="text-foreground">{taskTitle}</bdi>
    </p>
    {!setup && !error && <p>{t('common.loading')}</p>}
    {error && <p role="alert" className="text-destructive">{t('implement.operatePanel.setupFailed')}</p>}
    {setup && canStart && <>
      {!setup.installed && <>
        <p>{t('implement.operatePanel.installHint')}</p>
        <button disabled={busy} className={action} onClick={() => void configure('install')}>{t('implement.operatePanel.install')}</button>
      </>}
      {setup.installed && <>
        <details open={installedNow} className="space-y-1">
          <summary className="cursor-pointer text-primary">{t('implement.operatePanel.extensionSetup')}</summary>
          <p>{t('implement.operatePanel.setupHint')}</p>
          <code className="block select-text break-all rounded bg-background p-1.5">{setup.directory}</code>
          <div className="flex flex-wrap items-center gap-2">
            <button disabled={busy} className={action} onClick={() => void configure('reveal')}>{t('implement.operatePanel.reveal')}</button>
            <button disabled={busy} className="text-destructive" onClick={() => void configure('remove')}>{t('implement.operatePanel.removeLink')}</button>
          </div>
        </details>
        <p>{t('implement.operatePanel.pairHint')}</p>
        {(state.phase === 'failed' || state.phase === 'closed') &&
          <p role="status">{t('implement.operatePanel.linkClosed')}</p>}
        <button disabled={busy} className={action} onClick={() => {
          disconnect();
          connection.current = linkOperateChrome(task, label, setState);
        }}>{t('implement.operatePanel.createCode')}</button>
      </>}
    </>}
    {state.phase === 'starting' && <p>{t('common.loading')}</p>}
    {state.phase === 'waiting' && <>
      <p>{t('implement.operatePanel.pairCode')}</p>
      <div className="flex items-center gap-2">
        <code className="select-all rounded bg-background px-1.5 py-1 font-mono">{state.code.match(/.{4}/g)?.join(' ')}</code>
        <PanelHeaderIconButton icon={copy ? 'check' : 'copy'} label={t('implement.operatePanel.copyCode')}
          onClick={() => void navigator.clipboard.writeText(state.code).then(() => setCopy(true), () => setCopy(false))} />
      </div>
    </>}
    {'origin' in state && <p dir="ltr" className="break-all font-medium">{state.origin}</p>}
    {state.phase === 'proposed' && <p>{t('implement.operatePanel.proposed')}</p>}
    {linked && <p className="text-muted-foreground">{t('implement.operatePanel.linkActive')}</p>}
    {!canStart && <div className="flex flex-wrap items-center gap-2">
      {state.phase === 'proposed' && <button className={action} onClick={() => connection.current?.control('confirm')}>{t('common.confirm')}</button>}
      {linked && <button className={action} onClick={() => connection.current?.control('focus')}>{t('implement.operatePanel.focusChrome')}</button>}
      <button className="hover:underline" onClick={disconnect}>{linked ? t('implement.operatePanel.unlink') : t('common.cancel')}</button>
    </div>}
    {linked && state.selection && <BrowserExcerptReview key={JSON.stringify(state.selection)}
      task={task} excerpt={{ ...state.selection, origin: state.origin }} dismiss={() => connection.current?.discard()} />}
  </section>;
}
