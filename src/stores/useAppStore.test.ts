import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { createLifecycleScope } from '../services/lifecycleScope';
import * as preferences from '../services/preferences';
import * as bridge from '../services/tauriRuntimeBridge';
import { useAppStore } from './useAppStore';
import { useArchitectLibraryStore } from './useArchitectLibraryStore';

const original = useAppStore.getState();
let stored: Record<string, unknown>;
let written: string[];
let restores: Array<() => void>;

describe('useAppStore', () => {
  beforeEach(() => {
    stored = {}; written = [];
    const load = spyOn(preferences, 'loadPreference').mockImplementation(async key =>
      (key in stored ? stored[key] : preferences.PREF_DEFAULTS[key as keyof typeof preferences.PREF_DEFAULTS]) as never);
    const save = spyOn(preferences, 'savePreference').mockImplementation(async key => { written.push(key); });
    const invoke = spyOn(bridge, 'invoke').mockImplementation(async command => { throw new Error(`Unexpected IPC: ${command}`); });
    restores = [load, save, invoke].map(spy => () => spy.mockRestore());
  });
  afterEach(() => {
    restores.forEach(restore => restore());
    useAppStore.setState(original, true);
  });

  it('restores the workspace without reading or rewriting anything about former code projects', async () => {
    Object.assign(stored, { [preferences.PREF_KEYS.LAST_ACTIVE_MODE]: 'Chat', [preferences.PREF_KEYS.LEFT_PANEL_WIDTH]: 333,
      [preferences.PREF_KEYS.RECENT_PROJECTS]: [{ projectId: 'old' }] });
    await useAppStore.getState().initialize();
    expect(useAppStore.getState()).toMatchObject({ mode: 'Chat', leftPanelWidth: 333, isLoading: false, lastError: null });
    expect(useAppStore.getState()).not.toHaveProperty('standaloneProjects');
    expect(written).toEqual([]);
  });

  it('reopens the selected blueprint only when Architect is restored', async () => {
    const restore = spyOn(useArchitectLibraryStore.getState(), 'restoreSelection').mockResolvedValue(undefined);
    restores.push(() => restore.mockRestore());
    stored[preferences.PREF_KEYS.LAST_ACTIVE_MODE] = 'Implement';
    await useAppStore.getState().initialize();
    expect(restore).not.toHaveBeenCalled();
    stored[preferences.PREF_KEYS.LAST_ACTIVE_MODE] = 'Architect';
    await useAppStore.getState().initialize();
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('falls back to Operate for an unknown stored mode and reports a failed read', async () => {
    stored[preferences.PREF_KEYS.LAST_ACTIVE_MODE] = 'Removed';
    await useAppStore.getState().initializeCritical();
    expect(useAppStore.getState().mode).toBe('Implement');
    spyOn(preferences, 'loadPreference').mockRejectedValue(new Error('Preferences unavailable'));
    await useAppStore.getState().initializeCritical();
    expect(useAppStore.getState()).toMatchObject({ isLoading: false, lastError: 'Preferences unavailable' });
  });

  it('stops startup after a pending read without replacing the visible workspace', async () => {
    const scope = createLifecycleScope();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    spyOn(preferences, 'loadPreference').mockImplementation(async () => { await pending; return 'Architect' as never; });
    useAppStore.setState({ mode: 'Chat' });
    const starting = useAppStore.getState().initializeCritical(scope).catch((error: unknown) => error as Error);
    scope.stop(); release();
    expect((await starting as Error).name).toBe('LifecycleStoppedError');
    expect(useAppStore.getState().mode).toBe('Chat');
  });

  it('remembers the active mode', () => {
    useAppStore.getState().setMode('Chat');
    expect(useAppStore.getState().mode).toBe('Chat');
    expect(written).toEqual([preferences.PREF_KEYS.LAST_ACTIVE_MODE]);
  });
});
