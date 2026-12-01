import { create } from "zustand";

export type ArchitectView = "flow" | "agents" | "skills" | "tools" | "launch" | "resources";

interface ArchitectViewState {
  /** The detail dialog requested for each draft or version. Flow dismisses it. */
  views: Record<string, ArchitectView>;
  setView: (key: string, view: ArchitectView) => void;
}

export const useArchitectViewStore = create<ArchitectViewState>(set => ({
  views: {},
  setView: (key, view) => set(state => ({ views: { ...state.views, [key]: view } })),
}));
