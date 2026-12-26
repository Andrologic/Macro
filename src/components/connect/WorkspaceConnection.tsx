import { useMemo, type ReactNode } from 'react';
import { macroConnectReaderPorts, macroConnectReaderScope } from '../../composition/macroConnectReader';
import { macroPilotNativeClient } from '../../services/macroPilot/nativeClient';
import { useAppStore } from '../../stores/useAppStore';
import { useChatStore } from '../../stores/useChatStore';
import { usePilotStore } from '../../stores/usePilotStore';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import { RemoteChatProvider } from './ConnectedWorkspace';

export function ConnectedWorkspace({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const chat = useAppStore(s => s.mode === 'Chat');
  const scope = usePilotStore(s => enabled && chat && s.account && s.deviceSession?.state === 'active'
    && !s.sessionVerification && s.vaultStatus === 'ready'
    ? macroConnectReaderScope(macroPilotNativeClient)
    : null);
  const ports = useMemo(() => {
    if (!scope) return null;
    try { return macroConnectReaderPorts(macroPilotNativeClient); }
    catch { return null; }
  }, [scope]);
  const transferEnabled = usePilotStore(s => s.status === 'connected' && s.allowRemoteAccess !== false);
  const archived = useViewFilterStore(s => s.chat.showArchived);
  const localId = useChatStore(s => s.selectedConversationId);
  return <RemoteChatProvider ports={ports} archived={archived} localId={localId} transferEnabled={transferEnabled}>{children}</RemoteChatProvider>;
}
