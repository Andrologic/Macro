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
    find('Disable shortcut').focus();
    await act(async () => find('Disable shortcut').click());
    expect(document.activeElement === find('Record shortcut')).toBe(true);
    expect(current()).toBeNull();
    find('Reset to default').focus();
    await act(async () => find('Reset to default').click());
    expect(document.activeElement === find('Record shortcut')).toBe(true);
    expect(current()).toBe(original);
  });

  it('names Operate when resetting Architect would overwrite its shortcut', async () => {
    const { setBinding, bindings } = useShortcutsStore.getState();
    setBinding('app.switchMode.architect', null);
    setBinding('app.switchMode.implement', bindings['app.switchMode.architect']);
    const before = { ...useShortcutsStore.getState().bindings };
    await act(async () => root.render(<SettingsSearchProvider><ShortcutsView /></SettingsSearchProvider>));
    const reset = container.querySelector<HTMLButtonElement>('button[aria-label="Reset to default · Switch to Architect mode"]')!;
    await act(async () => reset.click());
    const error = container.querySelector('[role="alert"]');
    expect(error?.textContent).toContain(' + 1');
    expect(error?.textContent).toContain('Operate');
    expect(useShortcutsStore.getState().bindings).toEqual(before);
  });

  it('exposes history bindings for editing only in custom mode', async () => {
    await act(async () => root.render(<SettingsSearchProvider><ShortcutsView /></SettingsSearchProvider>));
    const history = () => container.querySelectorAll('span[title="Prompt history"]');
    expect(Array.from(history(), key => key.textContent)).toEqual(['Fixed↑', 'Fixed↓']);
    const custom = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Custom shortcuts')!;
    await act(async () => custom.click());
    expect(useShortcutsStore.getState().promptHistoryNavigationMode).toBe('shortcut_only');
    expect(history().length).toBe(0);
  });

  it('shows the refused keys beside the action and preserves its previous binding', async () => {
    await act(async () => root.render(<SettingsSearchProvider><ShortcutsView /></SettingsSearchProvider>));
    const edit = container.querySelector<HTMLButtonElement>('button[title="Record shortcut"]')!;
    const original = useShortcutsStore.getState().bindings['app.openSettings'];
    await act(async () => edit.click());
    await act(async () => {
      const mac = navigator.platform.toLowerCase().includes('mac');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', ctrlKey: !mac, metaKey: mac }));
    });
    const error = container.querySelector('[role="alert"]');
    expect(error?.textContent).toContain(' + 1');
    expect(error?.textContent).toContain('Architect');
    expect(useShortcutsStore.getState().bindings['app.openSettings']).toBe(original);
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
