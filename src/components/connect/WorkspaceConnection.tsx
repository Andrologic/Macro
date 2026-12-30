import { useOperateSelection } from '../../services/operateWorkspace';
import { useArchitectLibraryStore } from '../../stores/useArchitectLibraryStore';
import { useMemo, type ReactNode } from 'react';
import { macroConnectReaderPorts, macroConnectReaderScope } from '../../composition/macroConnectReader';
import { macroPilotNativeClient } from '../../services/macroPilot/nativeClient';
import { useAppStore } from '../../stores/useAppStore';
import { useChatStore } from '../../stores/useChatStore';
import { usePilotStore } from '../../stores/usePilotStore';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import { RemoteWorkspaceProvider } from './ConnectedWorkspace';

export function ConnectedWorkspace({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const mode = useAppStore(s => s.mode);
  const blueprint = useArchitectLibraryStore(s => s.blueprintId);
  const { target } = useOperateSelection();
  const scope = usePilotStore(s => enabled && s.account && s.deviceSession?.state === 'active'
    && !s.sessionVerification && s.vaultStatus === 'ready'
    ? macroConnectReaderScope(macroPilotNativeClient)
    : null);
  const ports = useMemo(() => {
    if (!scope) return null;
    try { return macroConnectReaderPorts(macroPilotNativeClient); }
    catch { return null; }
  }, [scope]);
  const transferEnabled = usePilotStore(s => s.status === 'connected' && s.allowRemoteAccess !== false);
  const archived = useViewFilterStore(s => mode === 'Chat' && s.chat.showArchived);
  const chatId = useChatStore(s => s.selectedConversationId);
  const localId = mode === 'Architect' ? blueprint : mode === 'Implement' ? target : chatId;
  return <RemoteWorkspaceProvider mode={mode === 'Implement' ? 'Operate' : mode} ports={ports} archived={archived} localId={localId} transferEnabled={transferEnabled}>{children}</RemoteWorkspaceProvider>;
}
