import { ServerMcpContext } from '../../components/settings/views/ServerMcpSection';
import { ServerProvidersContext } from '../../components/settings/views/ServerProvidersSection';
import SettingsModal from '../../components/settings/SettingsModal';
import { ServerAssociationContext } from '../../components/settings/views/ServerAssociationSection';
import { useMacroServerStore } from '../../stores/useMacroServerStore';

/** Settings with the personal server of the current Connect session. */
export default function ServerSettingsModal() {
  const association = useMacroServerStore(state => state.association);
  const mcp = useMacroServerStore(state => state.mcp);
  const providers = useMacroServerStore(state => state.providers);
  return (
    <ServerAssociationContext.Provider value={association}>
      <ServerProvidersContext.Provider value={providers}>
        <ServerMcpContext.Provider value={mcp}><SettingsModal /></ServerMcpContext.Provider>
      </ServerProvidersContext.Provider>
    </ServerAssociationContext.Provider>
  );
}
