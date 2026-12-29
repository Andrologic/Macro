import { expect, it, mock } from 'bun:test';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { OperateBrowserSession } from '../services/operateBrowserSession';
import { useOperateTabsStore } from './useOperateTabsStore';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

async function detachedTab() {
  const url = 'https://example.com/';
  const session = new OperateBrowserSession(url, true);
  const tab = { kind: 'browser' as const, id: session.label, session };
  const task = session.label;
  const store = useOperateTabsStore.getState();
  const group = () => useOperateTabsStore.getState().byTask.get(task);
  const pending = Promise.withResolvers<void>();
  const sync: unknown[] = [];
  let attempts = 0;
  mockIPC((command, args) => {
    if (command === 'operate_browser_sync') sync.push(args);
    if (command === 'operate_browser_close' && ++attempts === 1) return pending.promise;
  }, { shouldMockEvents: true });
  store.open(task, tab);
  session.present({ bounds: { x: 0, y: 0, width: 400, height: 300 }, zoom: 1 });
  await tick();
  await emit(session.label, { kind: 'finished', url });
  session.setDetached(true);
  await tick();
  const id = session.state.getState().detached;
  expect(id).toBeString();
  return { session, tab, task, store, group, pending, sync, id, attempts: () => attempts };
}

it('keeps a detached tab on close failure, handles its window cross and retries closure', async () => {
  const { session, tab, task, store, group, pending, sync, id, attempts } = await detachedTab();
  const closed = mock(() => undefined);
  try {
    store.close(task, tab.id, closed);
    expect(group()?.tabs[0]).toBe(tab);
    expect(session.state.getState().detached).toBe(id);
    pending.reject(new Error('Window busy'));
    await tick();
    expect(closed).not.toHaveBeenCalled();
    expect(group()?.activeId).toBe(tab.id);
    expect(session.state.getState()).toMatchObject({ detached: id, phase: 'ready', issue: 'window' });
    await emit(session.label, { kind: 'attach', id });
    await tick();
    expect(session.state.getState().detached).toBeNull();
    expect(sync.at(-1)).toMatchObject({ detached: null, url: null });
    store.close(task, tab.id, closed);
    store.open(task, { kind: 'files', id: 'files' });
    await tick();
    expect(attempts()).toBe(2);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(group()).toEqual({ activeId: 'files', tabs: [{ kind: 'files', id: 'files' }] });
  } finally {
    store.clearTask(task);
    clearMocks();
  }
});

it('queues attachment during task cleanup if native closure fails', async () => {
  const { session, task, store, group, pending, sync, id } = await detachedTab();
  try {
    store.clearTask(task);
    await emit(session.label, { kind: 'attach', id });
    expect(sync.at(-1)).toMatchObject({ detached: id });
    pending.reject(new Error('Window busy'));
    await tick();
    expect(sync.at(-1)).toMatchObject({ detached: null, url: null });
    expect(group()?.tabs[0]?.id).toBe(session.label);
    store.clearTask(task);
    await tick();
    expect(group()).toBeUndefined();
  } finally {
    store.clearTask(task);
    clearMocks();
  }
});
