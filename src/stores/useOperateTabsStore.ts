import { create } from 'zustand';
import { OperateBrowserSession } from '../services/operateBrowserSession';

export type OperateSurfaceKind = 'changes' | 'files' | 'terminal' | 'browser';
export type OperateSurface =
  | { id: string; kind: 'changes' | 'files' | 'terminal' }
  | { id: string; kind: 'browser'; session: OperateBrowserSession }
  | { id: string; kind: 'file'; root: string; path: string; name: string };

type TabGroup = { tabs: OperateSurface[]; activeId: string | null };
export const EMPTY_OPERATE_TABS: TabGroup = { tabs: [], activeId: null };

export function browserTab(initial?: string) {
  const session = new OperateBrowserSession(initial);
  return { id: session.label, kind: 'browser' as const, session };
}

interface OperateTabsStore {
  byTask: Map<string, TabGroup>;
  open: (taskId: string, surface: OperateSurface) => void;
  activate: (taskId: string, id: string) => void;
  close: (taskId: string, id: string) => void;
  clearTask: (taskId: string) => void;
}

export const useOperateTabsStore = create<OperateTabsStore>(set => {
  const update = (taskId: string, change: (group: TabGroup) => TabGroup) =>
    set(state => {
      const byTask = new Map(state.byTask);
      const group = change(byTask.get(taskId) ?? EMPTY_OPERATE_TABS);
      if (group.tabs.length) byTask.set(taskId, group);
      else byTask.delete(taskId);
      return { byTask };
    });
  return {
    byTask: new Map(),
    open: (taskId, surface) => update(taskId, group => ({
      tabs: group.tabs.some(tab => tab.id === surface.id) ? group.tabs : [...group.tabs, surface],
      activeId: surface.id,
    })),
    activate: (taskId, id) => update(taskId, group =>
      group.tabs.some(tab => tab.id === id) ? { ...group, activeId: id } : group),
    close: (taskId, id) => update(taskId, group => {
      const index = group.tabs.findIndex(tab => tab.id === id);
      if (index < 0) return group;
      const tab = group.tabs[index];
      if (tab.kind === 'browser') tab.session.close();
      const tabs = group.tabs.filter(tab => tab.id !== id);
      return { tabs, activeId: group.activeId === id ? (tabs[index] ?? tabs.at(-1))?.id ?? null : group.activeId };
    }),
    clearTask: taskId => update(taskId, group => {
      for (const tab of group.tabs) if (tab.kind === 'browser') tab.session.close();
      return EMPTY_OPERATE_TABS;
    }),
  };
});
