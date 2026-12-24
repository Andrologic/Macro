import { persistentPublications } from "../services/architectPublicationJournal";
import { desktopRevocationStorage, type RevocationStorage } from "../services/operateRevocationJournal";
import { create } from "zustand";
import type { VersionKey } from "../services/ipc/architectLibrary";
import { ArchitectPublication, type PublicationJournal, type PublicationTransport } from "../services/architectPublication";
import { readArchivedPublication, withPublicationTransfer, type PublicationPort } from "../services/architectPublicationTransfer";

interface ArchitectLaunchState {
  journal: PublicationJournal;
  publication: ArchitectPublication | null;
  bindPublication: (transport: PublicationTransport | PublicationPort | null) => Promise<void>;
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
    ...(port.load && { load: (key: VersionKey) => port.load!(key) }),
    exchange: request => port.exchange(request),
  };
  return withPublicationTransfer(bound, readArchivedPublication);
}

export function createArchitectLaunchStore(storage?: RevocationStorage | null) {
  let epoch = 0;
  let writing = Promise.resolve();
  return create<ArchitectLaunchState>((set, get) => ({
    journal: new Map(),
    publication: null,
    bindPublication: async transport => {
      const current = ++epoch;
      const active = () => current === epoch;
      const window = get().window?.deployment ? null : get().window;
      if (!transport) return set({ publication: null, window });
      const bound = "stage" in transport ? transport : desktopTransport(transport, get);
      const db = storage === undefined ? desktopRevocationStorage() : storage;
      if (!db) {
        set({ publication: new ArchitectPublication(bound, get().journal, undefined, active), window });
        return;
      }

      set({ publication: null, window });
      const durable = persistentPublications(db, bound);
      try {
        await writing;
        await durable.restore();
      } catch {
        return;
      }
      if (!active()) return;
      const save = async () => {
        try {
          const write = durable.save();
          writing = write.catch(() => {});
          await write;
        } catch (error) {
          if (active()) {
            epoch++;
            set(state => ({ publication: null, window: state.window?.deployment ? null : state.window }));
          }
          throw error;
        }
      };
      set({ journal: durable.journal, publication: new ArchitectPublication(bound, durable.journal, save, active) });
    },
    deploy: (saved, name) => {
      const { publication } = get();
      if (!publication?.canOpen(saved)) return;
      const pending = publication.pendingVersion(saved);
      const version = { ...saved, number: pending ?? saved.number };
      const show = () => set({ window: { version, deployment: { version, name, service: publication } } });
      const { transport } = publication;
      // A pending receipt needs no description of the version.
      if (pending !== undefined || !transport.load) return show();
      const { window } = get();
      transport.load(version).then(() => {
        // The person may have moved on, or the session may have changed.
        if (get().publication === publication && get().window === window && publication.canOpen(saved)) show();
      }, () => { /* The adapter reports its own failure. */ });
    },
    window: null,
    open: version => set({ window: { version } }),
    close: () => set({ window: null }),
  }));
}

export const useArchitectLaunchStore = createArchitectLaunchStore();
