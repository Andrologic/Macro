import { create } from "zustand";
import type { VersionKey } from "../services/ipc/architectLibrary";
import { ArchitectPublication, type PublicationJournal, type PublicationTransport } from "../services/architectPublication";

interface ArchitectLaunchState {
  journal: PublicationJournal;
  publication: ArchitectPublication | null;
  bindPublication: (transport: PublicationTransport | null) => void;
  deploy: (version: VersionKey, name: string) => void;
  window: { version?: VersionKey; deployment?: { version: VersionKey; name: string; service: ArchitectPublication } } | null;
  open: (version?: VersionKey) => void;
  close: () => void;
}

export const useArchitectLaunchStore = create<ArchitectLaunchState>(set => ({
  journal: new Map(),
  publication: null,
  bindPublication: transport => set(state => ({
    publication: transport ? new ArchitectPublication(transport, state.journal) : null,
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
