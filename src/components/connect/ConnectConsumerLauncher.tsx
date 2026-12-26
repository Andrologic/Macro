import { lazy, Suspense, useRef, useState } from 'react';
import { Monitor } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePilotStore } from '../../stores/usePilotStore';
import { macroConnectReaderPorts } from '../../composition/macroConnectReader';
import { macroPilotNativeClient } from '../../services/macroPilot/nativeClient';
import type { ConsumerReaderPorts } from '../../services/macroPilot/consumerReader';
const ReaderDialog = lazy(() => import('./ConnectConsumerDialog').then(module => ({ default: module.ConnectConsumerDialog })));
export function ConnectConsumerLauncher({ enabled, createPorts }: { enabled: boolean; createPorts(): ConsumerReaderPorts }) {
  const { t } = useTranslation(); const button = useRef<HTMLButtonElement>(null);
  const [ports, setPorts] = useState<ConsumerReaderPorts | null>(null); const [failed, setFailed] = useState(false);
  return <div className="shrink-0 border-t border-border p-2">
    <button ref={button} type="button" disabled={!enabled} aria-haspopup="dialog"
      className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary disabled:opacity-50"
      onClick={() => {
        try { setPorts(createPorts()); setFailed(false); } catch { setFailed(true); }
      }}>
      <Monitor aria-hidden="true" size={14} className="shrink-0" />
      <span className="truncate">{t('settings.connectReader.launchTitle')}</span>
    </button>
    {failed && <p role="alert" className="text-xs text-destructive">{t('settings.connectReader.errors.context_changed')}</p>}
    {ports && <Suspense fallback={<p role="status">{t('common.loading')}</p>}><ReaderDialog ports={ports} onClose={() => setPorts(null)} returnFocusRef={button} /></Suspense>}
  </div>;
}

export function OtherComputers() {
  const available = usePilotStore(state => Boolean(state.account && state.deviceSession?.state === 'active'
    && !state.sessionVerification && state.vaultStatus === 'ready'));
  const enabled = usePilotStore(state => !state.busy || state.reading);
  return available ? <ConnectConsumerLauncher enabled={enabled} createPorts={() => macroConnectReaderPorts(macroPilotNativeClient)} /> : null;
}
