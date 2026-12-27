import { useState } from 'react';
import { useProviderStore } from '../../stores/useProviderStore';
import type { ProviderConfig } from '../../types';

export type ConnectionPhase = 'idle' | 'checking' | 'installing' | 'browser';

const wasCancelled = (error: unknown) => error instanceof Error && error.message.endsWith('was cancelled.');

/** One-click sign-in for the AIs linked to an account. Copilot first installs its runtime when it is missing. */
export const useAgentConnection = (provider: ProviderConfig) => {
  const download = useProviderStore((state) => state.copilotDownloadStateByProvider[provider.id]);
  const deviceLogin = useProviderStore((state) => state.copilotAuthStateByProvider[provider.id]);
  const [checking, setChecking] = useState(false);

  let phase: ConnectionPhase = 'idle';
  if (download) phase = 'installing';
  else if (deviceLogin || provider.authStatus === 'authorizing') phase = 'browser';
  else if (checking) phase = 'checking';

  const connectCopilot = async () => {
    const store = useProviderStore.getState;
    const status = () => store().copilotStatusByProvider[provider.id];
    const linked = () => status()?.runtime_status === 'ready' && status()?.auth_status === 'connected';
    await store().testConnection(provider.id);
    if (linked()) return;
    if (!status() || status()?.runtime_status === 'missing' || status()?.runtime_status === 'update_required') {
      await store().startCopilotRuntimeDownload(provider.id);
      if (linked()) return;
    }
    await store().startCopilotAuth(provider.id);
  };

  /** Rejects with a readable error; a sign-in the user cancelled is not one. */
  const connect = async () => {
    setChecking(true);
    try {
      if (provider.providerType === 'copilot') await connectCopilot();
      else await useProviderStore.getState().startChatGptAuth(provider.id);
    } catch (error) {
      if (!wasCancelled(error)) throw error;
    } finally {
      setChecking(false);
    }
  };

  const cancel = async () => {
    const store = useProviderStore.getState();
    if (provider.providerType !== 'copilot') await store.cancelChatGptAuth(provider.id);
    else if (download) await store.cancelCopilotRuntimeDownload(provider.id);
    else await store.cancelCopilotAuth(provider.id);
  };

  const progress = download?.totalBytes ? Math.min(100, Math.round((download.downloadedBytes / download.totalBytes) * 100)) : null;
  return { phase, progress, userCode: deviceLogin?.userCode, verificationUrl: deviceLogin?.verificationUrl, connect, cancel };
};
