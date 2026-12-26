import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ProfileStartupError, retryProfileStartup } from '../services/ipc/profileStartup';
import { windowClose } from '../services/tauriWindow';

function ProfileRecoveryScreen({ error }: { error: ProfileStartupError }) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState('');
  const [restarting, setRestarting] = useState(false);
  const { diagnostics } = error.recovery;
  const button = 'rounded-lg border border-border px-3 py-2 hover:bg-accent disabled:opacity-50';
  const retry = async () => {
    setRestarting(true);
    try { await retryProfileStartup(); }
    catch { setRestarting(false); setFeedback(t('startupFailure.recoveryActionFailed')); }
  };
  const quit = async () => {
    try { await windowClose(); }
    catch { setFeedback(t('startupFailure.recoveryActionFailed')); }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(diagnostics);
      setFeedback(t('startupFailure.diagnosticsCopied'));
    } catch { setFeedback(t('startupFailure.recoveryActionFailed')); }
  };
  return <main className="flex h-full min-h-0 flex-col bg-background text-foreground">
    <div data-tauri-drag-region className="h-10 shrink-0" />
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto px-6">
      <section role="alert" className="w-full max-w-lg space-y-3 rounded-xl border border-border bg-card p-6 text-sm">
        <h1 className="text-lg font-semibold">{t('startupFailure.profileOpenFailedTitle')}</h1>
        <p className="text-muted-foreground">{t('startupFailure.profileOpenFailedHint')}</p>
        <details>
          <summary>{t('startupFailure.diagnostics')}</summary>
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all">{diagnostics}</pre>
        </details>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={restarting} onClick={() => void retry()}>{t('common.retry')}</button>
          <button type="button" className={button} onClick={() => void copy()}>{t('startupFailure.copyDiagnostics')}</button>
          <button type="button" className={button} onClick={() => void quit()}>{t('startupFailure.recoveryQuit')}</button>
        </div>
        <p role="status" className="text-muted-foreground">{feedback}</p>
      </section>
    </div>
  </main>;
}

export function StartupErrorScreen({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (error instanceof ProfileStartupError) return <ProfileRecoveryScreen error={error} />;
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  const sessionReplaced = code === 'BROWSER_RUNTIME_SESSION_REPLACED';
  const connectionUnavailable = typeof code === 'string' && [
    'BROWSER_RUNTIME_UNAVAILABLE', 'BROWSER_RUNTIME_CONNECTION_ERROR', 'BROWSER_RUNTIME_CONNECTION_CLOSED',
  ].includes(code);
  if (connectionUnavailable) return <section role="alert" className="space-y-3 p-4 text-sm">
    <h1>{t('startupFailure.runtimeUnavailableTitle')}</h1>
    <p>{t('startupFailure.runtimeUnavailableHint')}</p>
    <button type="button" className="rounded-lg border border-border px-3 py-2 hover:bg-accent"
      onClick={() => window.location.reload()}>{t('common.retry')}</button>
  </section>;
  if (sessionReplaced) return <section role="alert" className="space-y-3 p-4 text-sm">
    <h1>{t('startupFailure.sessionReplacedTitle')}</h1>
    <p>{t('startupFailure.sessionReplacedHint')}</p>
    <button type="button" className="rounded-lg border border-border px-3 py-2 hover:bg-accent"
      onClick={() => window.location.reload()}>{t('startupFailure.sessionReplacedReload')}</button>
  </section>;
  return <section role="alert" className="space-y-3 p-4 text-sm">
    <h1>{t('startupFailure.profileOpenFailedTitle')}</h1>
    <p>{t('startupFailure.profileOpenFailedHint')}</p>
    <details><summary>{t('startupFailure.diagnostics')}</summary><pre className="whitespace-pre-wrap break-all">{String(error)}</pre></details>
    <button type="button" className="rounded-lg border border-border px-3 py-2 hover:bg-accent" onClick={() => window.location.reload()}>{t('common.retry')}</button>
  </section>;
}
