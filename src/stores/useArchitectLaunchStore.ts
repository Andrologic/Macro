import { create } from "zustand";
import type { VersionKey } from "../services/ipc/architectLibrary";
import { ArchitectPublication, type PublicationJournal, type PublicationTransport } from "../services/architectPublication";
import { readArchivedPublication, withPublicationTransfer, type PublicationPort } from "../services/architectPublicationTransfer";

interface ArchitectLaunchState {
  journal: PublicationJournal;
  publication: ArchitectPublication | null;
  bindPublication: (transport: PublicationTransport | PublicationPort | null) => void;
  deploy: (version: VersionKey, name: string) => void;
  window: { version?: VersionKey; deployment?: { version: VersionKey; name: string; service: ArchitectPublication } } | null;
  open: (version?: VersionKey) => void;
  close: () => void;
}

function desktopTransport(port: PublicationPort, get: () => ArchitectLaunchState): PublicationTransport {
  // Keep the live session fields without installing stage on the injected port.
  // Rebinding invalidates even a transfer currently awaiting local IPC.
  const bound: PublicationPort = {
    get permissions() { return get().publication?.transport === bound ? port.permissions : []; },
    get contract() { return port.contract; },
    get access() { return port.access; },
    get server() { return port.server; },
    get relayOrigin() { return port.relayOrigin; },
    get session_id() { return port.session_id; },
    get device_id() { return port.device_id; },
    get account_id() { return port.account_id; },
    get instance_id() { return port.instance_id; },
    get space_id() { return port.space_id; },
    get library_id() { return port.library_id; },
    get rights_generation() { return port.rights_generation; },
    get capabilities() { return port.capabilities; },
    now: () => port.now(),
    id: () => port.id(),
    describe: key => port.describe(key),
    exchange: request => port.exchange(request),
  };
  return withPublicationTransfer(bound, readArchivedPublication);
}

export const useArchitectLaunchStore = create<ArchitectLaunchState>((set, get) => ({
  journal: new Map(),
  publication: null,
  bindPublication: transport => set(state => ({
    publication: transport ? new ArchitectPublication(
      "stage" in transport ? transport : desktopTransport(transport, get),
      state.journal,
    ) : null,
    window: state.window?.deployment ? null : state.window,
  })),
  deploy: (saved, name) => set(({ publication }) => {
    if (!publication?.canOpen(saved)) return {};
    const version = { ...saved, number: publication.pendingVersion(saved) ?? saved.number };
    return { window: { version, deployment: { version, name, service: publication } } };
  }),
  window: null,
  open: version => set({ window: { version } }),
  close: () => set({ window: null }),
}));
