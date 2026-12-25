import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { create } from 'zustand';
import { commandRegistry } from '../../../shortcuts/runtime';
import { useShortcutsStore } from '../../../stores/useShortcutsStore';
import { installReactI18nextMock } from '../../../test-utils/reactI18nextMock';
import { SettingsSearchProvider } from '../search/SettingsSearch';

installReactI18nextMock();
const useAppStore = create(() => ({ mode: 'Chat' as const, settingsOpen: true }));
mock.module('../../../stores/useAppStore', () => ({ useAppStore }));
mock.module('../../../stores/useChatStore', () => ({
  useChatStore: (selector: (state: { selectedConversationId: null }) => unknown) =>
    selector({ selectedConversationId: null }),
}));
const { ShortcutsView } = await import('./ShortcutsView');
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const initial = useShortcutsStore.getState();

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useShortcutsStore.setState(initial);
  useAppStore.setState({ settingsOpen: true });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  mock.restore();
});

describe('ShortcutsView', () => {
  it('edits keys in place, cancels cleanly and restores a disabled binding', async () => {
    await act(async () => root.render(<SettingsSearchProvider><ShortcutsView /></SettingsSearchProvider>));
    const find = (title: string) => container.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
    const current = () => useShortcutsStore.getState().bindings['app.openSettings'];
    const original = current();
    await act(async () => find('Record shortcut').click());
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(current()).toBe(original);
    await act(async () => find('Disable shortcut').click());
    expect(current()).toBeNull();
    await act(async () => find('Reset to default').click());
    expect(current()).toBe(original);
  });

  it('exposes history bindings for editing only in custom mode', async () => {
    await act(async () => root.render(<SettingsSearchProvider><ShortcutsView /></SettingsSearchProvider>));
    const history = () => container.querySelectorAll('button[disabled] kbd');
    expect(Array.from(history(), key => key.textContent)).toEqual(['↑', '↓']);
    const custom = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Custom shortcuts')!;
    await act(async () => custom.click());
    expect(useShortcutsStore.getState().promptHistoryNavigationMode).toBe('shortcut_only');
    expect(history().length).toBe(0);
  });

  it('caches commands and keeps the recorder listener until its inputs change', async () => {
    const list = spyOn(commandRegistry, 'list');
    const addListener = spyOn(window, 'addEventListener');
    const removeListener = spyOn(window, 'removeEventListener');
    const recorderAdds = () => addListener.mock.calls.filter(([type, , capture]) => type === 'keydown' && capture === true).length;
    const recorderRemoves = () => removeListener.mock.calls.filter(([type, , capture]) => type === 'keydown' && capture === true).length;
    const render = () => act(async () => {
      root.render(<SettingsSearchProvider><ShortcutsView /></SettingsSearchProvider>);
    });
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('button[title="Record shortcut"]')!.click());
    const listCalls = list.mock.calls.length;
    const adds = recorderAdds();
    const removes = recorderRemoves();
    expect(adds).toBe(1);
    await render();
    expect(list.mock.calls.length).toBe(listCalls);
    expect(recorderAdds()).toBe(adds);
    expect(recorderRemoves()).toBe(removes);

    await act(async () => useAppStore.setState({ settingsOpen: false }));
    expect(list.mock.calls.length).toBeGreaterThan(listCalls);
    let dispose!: () => void;
    await act(async () => {
      dispose = commandRegistry.register({
        id: 'test.shortcut', owner: 'test.shortcuts-view', order: 100,
        definition: { label: 'Extra shortcut', description: 'Synthetic command', category: 'app', defaultBinding: null },
        constraints: {}, contextHints: [], handler: () => true,
      });
    });
    expect(container.textContent).toContain('Extra shortcut');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', altKey: true, bubbles: true }));
    });
    expect(useShortcutsStore.getState().bindings['app.openSettings']).toBe('Alt+J');
    await act(async () => dispose());
    expect(container.textContent).not.toContain('Extra shortcut');
  });
});
