import { architectLibrary } from '../services/ipc/architectLibrary';
import { localMcpSource } from '../services/macroPilot/serverMcpDeclarations';
import i18n from '../i18n';
import { notify } from '../components/ui/toastService';
import { architectLaunch } from '../services/ipc/architectLaunch';
import { desktopServerContract } from '../services/macroPilot/macroServerContract';
import { macroPilotNativeClient } from '../services/macroPilot/nativeClient';
import { createServerSession } from '../services/macroPilot/serverSession';
import { desktopRevocationStorage } from '../services/operateRevocationJournal';
import { useArchitectLaunchStore } from '../stores/useArchitectLaunchStore';
import { useMacroServerStore } from '../stores/useMacroServerStore';
import { createServerSurfaces } from './macroServerSurfaces';
import { connectServerDevices } from './serverDevices';

/** Follow the Connect session for as long as the application runs. Nothing is
 * sent before a link is opened or a confirmed server is found. */
export function startMacroServerSession(client: Pick<typeof macroPilotNativeClient, 'serverTransport'> = macroPilotNativeClient): () => void {
  const storage = desktopRevocationStorage();
  if (!storage) return () => {};
  const session = createServerSession({
    transport: client.serverTransport(),
    contract: desktopServerContract,
    storage,
    surfaces: createServerSurfaces({
      storage, architect: useArchitectLaunchStore,
      preview: version => architectLaunch.prepare(version),
      mcpSource: library => localMcpSource(library, architectLibrary, version => architectLaunch.prepare(version)),
      settings: (providers, mcp) => useMacroServerStore.setState({ providers, mcp }),
      publish: operate => useMacroServerStore.setState({ operate }),
      publicationFailed: () => { notify.error(i18n.t('agsdl.deploy.unavailable', { ns: 'agsdl' })); },
    }),
    uncertain: () => notify.warning(i18n.t('settings.serverDevices.state.unknown')),
    publish: association => useMacroServerStore.setState({ association }),
  });
  const { openLink, dismiss, forget } = session;
  const disconnectDevices = connectServerDevices(session, storage);
  const stop = session.start();
  useMacroServerStore.setState({ session: { openLink, dismiss, forget } });
  return () => {
    useMacroServerStore.setState({ session: null });
    disconnectDevices();
    stop();
  };
}
