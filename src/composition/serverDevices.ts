import { createServerDevices } from '../services/macroPilot/serverDevices';
import type { createServerSession } from '../services/macroPilot/serverSession';
import type { RevocationStorage } from '../services/operateRevocationJournal';
import { pilotDeviceName } from '../services/tauriIpc';
import { useServerDevicesStore } from '../stores/useServerDevicesStore';

export function connectServerDevices(session: ReturnType<typeof createServerSession>, storage: RevocationStorage): () => void {
  useServerDevicesStore.setState({
    devices: createServerDevices(session.current, storage),
    joining: {
      accessCode: async () => session.accessCode(await pilotDeviceName().catch(() => '')),
      acceptAccess: session.acceptAccess,
    },
  });
  return () => useServerDevicesStore.setState({ devices: null, joining: null });
}
