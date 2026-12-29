import { create } from 'zustand';
import { OperateBrowserSession } from '../services/operateBrowserSession';
import type { BrowserProfile } from '../services/tauriIpc';

export type OperateSurfaceKind = 'files' | 'terminal' | 'browser';
export type OperateSurface =
  | { id: string; kind: 'files' | 'terminal' }
  | { id: string; kind: 'browser'; session: OperateBrowserSession }
  | { id: string; kind: 'file'; path: string; name: string };

type TabGroup = { tabs: OperateSurface[]; activeId: string | null };
export const EMPTY_OPERATE_TABS: TabGroup = { tabs: [], activeId: null };

export function browserTab(initial?: string, profile?: BrowserProfile) {
  const session = new OperateBrowserSession(initial, undefined, profile);
  return { id: session.label, kind: 'browser' as const, session };
}

export function isBrowserProfileSelected(id: string) {
  for (const { tabs } of useOperateTabsStore.getState().byTask.values()) {
    if (tabs.some(tab => tab.kind === 'browser' && tab.session.state.getState().profile?.id === id)) return true;
  }
  return false;
}

interface OperateTabsStore {
  byTask: Map<string, TabGroup>;
  /** `current` is the displayed strip, which also lists terminals restored by the terminal store. */
  open: (taskId: string, surface: OperateSurface, current?: OperateSurface[]) => void;
  /** Null shows the panel's home view and keeps the tabs. */
  activate: (taskId: string, id: string | null) => void;
  close: (taskId: string, id: string, onClosed?: (previous: TabGroup) => void) => void;
  attachWindows: (taskId: string) => void;
  clearTask: (taskId: string) => void;
}

export const useOperateTabsStore = create<OperateTabsStore>((set, get) => {
  const update = (taskId: string, change: (group: TabGroup) => TabGroup) =>
    set(state => {
      const byTask = new Map(state.byTask);
      const group = change(byTask.get(taskId) ?? EMPTY_OPERATE_TABS);
      if (group.tabs.length || group.activeId) byTask.set(taskId, group);
      else byTask.delete(taskId);
      return { byTask };
    });
  return {
    byTask: new Map(),
    open: (taskId, surface, current) => update(taskId, group => {
      const tabs = current ?? group.tabs;
      return { tabs: tabs.some(tab => tab.id === surface.id) ? tabs : [...tabs, surface], activeId: surface.id };
    }),
    activate: (taskId, activeId) => update(taskId, group => ({ ...group, activeId })),
    close: (taskId, id, onClosed) => {
      const tab = get().byTask.get(taskId)?.tabs.find(tab => tab.id === id);
      const remove = () => {
        const previous = get().byTask.get(taskId) ?? EMPTY_OPERATE_TABS;
        update(taskId, group => {
          const index = group.tabs.findIndex(tab => tab.id === id);
          if (index < 0) return group;
          const tabs = group.tabs.filter(tab => tab.id !== id);
          return { tabs, activeId: group.activeId === id ? (tabs[index] ?? tabs.at(-1))?.id ?? null : group.activeId };
        });
        onClosed?.(previous);
      };
      if (tab?.kind === 'browser') tab.session.close(remove);
      else remove();
    },
    attachWindows: taskId => {
      for (const tab of get().byTask.get(taskId)?.tabs ?? []) {
        if (tab.kind === 'browser') tab.session.setDetached(false);
      }
    },
    clearTask: taskId => {
      const browsers = get().byTask.get(taskId)?.tabs.filter(tab => tab.kind === 'browser') ?? [];
      update(taskId, group => ({
        tabs: browsers,
        activeId: browsers.some(tab => tab.id === group.activeId) ? group.activeId : null,
      }));
      for (const tab of browsers) get().close(taskId, tab.id);
    },
  };
});
