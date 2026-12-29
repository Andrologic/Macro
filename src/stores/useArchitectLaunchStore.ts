import { persistentPublications } from "../services/architectPublicationJournal";
import { desktopRevocationStorage, type RevocationStorage } from "../services/operateRevocationJournal";
import { create } from "zustand";
import { useArchitectLibraryStore } from "./useArchitectLibraryStore";
import type { BlueprintDraft, VersionKey } from "../services/ipc/architectLibrary";
import { ArchitectPublication, type PublicationJournal, type PublicationTransport } from "../services/architectPublication";
import { readArchivedPublication, withPublicationTransfer, type PublicationPort } from "../services/architectPublicationTransfer";

interface ArchitectLaunchState {
  journal: PublicationJournal;
  publication: ArchitectPublication | null;
  bindPublication: (transport: PublicationTransport | PublicationPort | null) => Promise<void>;
  deploy: (version: VersionKey, name: string, isCurrent?: () => boolean) => void;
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
    blueprintId: id => port.blueprintId?.(id),
    describe: key => port.describe(key),
    ...(port.load && { load: (key: VersionKey) => port.load!(key) }),
    exchange: (request, dispatch) => port.exchange(request, dispatch),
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
    deploy: (saved, name, isCurrent = () => true) => {
      const { publication } = get();
      if (!isCurrent() || !publication?.canOpen(saved)) return;
      const pending = publication.pendingVersion(saved);
      const version = { ...saved, number: pending ?? saved.number };
      const show = () => set({ window: { version, deployment: { version, name, service: publication } } });
      const { transport } = publication;
      // A pending receipt needs no description of the version.
      if (pending !== undefined || !transport.load) return show();
      const { window } = get();
      transport.load(version).then(() => {
        // The person may have moved on, or the session may have changed.
        if (get().publication === publication && get().window === window && isCurrent()
          && publication.pendingVersion(saved) === undefined && publication.canOpen(saved)) show();
      }, () => { /* The adapter reports its own failure. */ });
    },
    window: null,
    open: version => set({ window: { version } }),
    close: () => set({ window: null }),
  }));
}

export const useArchitectLaunchStore = createArchitectLaunchStore();

// Both freezing a draft and reading its archive can outlive the selected system or server session.
export function deploymentIntent(publication: ArchitectPublication, draft: BlueprintDraft) {
  const { version, versionNumber } = useArchitectLibraryStore.getState();
  const { window } = useArchitectLaunchStore.getState();
  const { transport } = publication;
  const { session_id, device_id, rights_generation, server } = transport;
  const pending = publication.pendingVersion({ blueprintId: draft.id });
  const selected = (selection: ReturnType<typeof useArchitectLibraryStore.getState>) =>
    selection.draft === draft && selection.draftStatus === "idle" && selection.versionNumber === versionNumber
      && selection.version === version;
  const available = (launch: ArchitectLaunchState) =>
    launch.publication === publication && launch.window === window
      && transport.session_id === session_id && transport.device_id === device_id && transport.rights_generation === rights_generation
      && publication.pendingVersion({ blueprintId: draft.id }) === pending
      && publication.available(pending === undefined ? "macro-server-publication-1" : "macro-server-receipts-1");
  const isCurrent = () => selected(useArchitectLibraryStore.getState()) && available(useArchitectLaunchStore.getState());
  return { server, name: draft.name, selected, available, isCurrent };
}
export type DeploymentIntent = ReturnType<typeof deploymentIntent>;
