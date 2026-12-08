import { createLifecycleScope } from '../services/lifecycleScope';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import {
  loadPersistedPreference,
  PREF_KEYS,
  savePreference,
} from '../services/preferences';
import {
  DEFAULT_ARCHITECT_VIEW_FILTERS,
  DEFAULT_CHAT_VIEW_FILTERS,
  DEFAULT_IMPLEMENT_VIEW_FILTERS,
  INDEFINITE_TASK_SNOOZE,
  type ArchivedViewFilter,
  type ImplementViewFilters,
  normalizeArchivedViewFilter,
  normalizeImplementViewFilters,
  resolveAvailableProjectFilter,
} from '../services/viewFilterPreferences';
import {
  useViewFilterStore,
  waitForViewFilterPersistence,
} from './useViewFilterStore';
import {
  installTauriRuntimeMock,
  removeTauriRuntimeMock,
} from '../test-utils/tauriRuntime';

const resetInMemoryStore = () => {
  useViewFilterStore.setState({
    implement: { ...DEFAULT_IMPLEMENT_VIEW_FILTERS },
    architect: { ...DEFAULT_ARCHITECT_VIEW_FILTERS },
    chat: { ...DEFAULT_CHAT_VIEW_FILTERS },
    isHydrated: false,
  });
};

describe('useViewFilterStore', () => {
  beforeEach(async () => {
    removeTauriRuntimeMock();
    await waitForViewFilterPersistence();
    await savePreference(PREF_KEYS.IMPLEMENT_VIEW_FILTERS, {
      ...DEFAULT_IMPLEMENT_VIEW_FILTERS,
    });
    await savePreference(PREF_KEYS.ARCHITECT_VIEW_FILTERS, {
      ...DEFAULT_ARCHITECT_VIEW_FILTERS,
    });
    await savePreference(PREF_KEYS.CHAT_VIEW_FILTERS, {
      ...DEFAULT_CHAT_VIEW_FILTERS,
    });
    resetInMemoryStore();
  });

  afterEach(() => {
    removeTauriRuntimeMock();
  });

  it('does not publish filters after application retirement and can retry', async () => {
    const owner = createLifecycleScope();
    const pending = useViewFilterStore.getState().hydrate(owner);
    owner.stop();
    await pending;
    expect(useViewFilterStore.getState().isHydrated).toBe(false);
    await useViewFilterStore.getState().hydrate();
    expect(useViewFilterStore.getState().isHydrated).toBe(true);
  });

  it('hydrates the durable filters after an in-memory restart', async () => {
    await savePreference(PREF_KEYS.IMPLEMENT_VIEW_FILTERS, {
      version: 1,
      projectId: 'project-2',
      status: 'blocked',
      showArchived: true,
    });
    await savePreference(PREF_KEYS.ARCHITECT_VIEW_FILTERS, {
      version: 1,
      showArchived: true,
    });
    await savePreference(PREF_KEYS.CHAT_VIEW_FILTERS, {
      version: 1,
      showArchived: true,
    });

    resetInMemoryStore();
    await useViewFilterStore.getState().hydrate();

    expect(useViewFilterStore.getState()).toMatchObject({
      implement: {
        version: 1,
        projectId: 'project-2',
        status: 'all',
        showArchived: true,
        showBlockedTasks: false, showWithoutInteraction: false,
      },
      architect: { version: 1, showArchived: true },
      chat: { version: 1, showArchived: true },
      isHydrated: true,
    });
  });

  it('persists Completed with project and archive filters across restart', async () => {
    await useViewFilterStore.getState().hydrate();
    useViewFilterStore.getState().setImplementStatusFilter('completed');
    useViewFilterStore.getState().setImplementProjectFilter('project-2');
    useViewFilterStore.getState().setImplementShowArchived(true);
    await waitForViewFilterPersistence();
    resetInMemoryStore();
    await useViewFilterStore.getState().hydrate();
    expect(useViewFilterStore.getState().implement).toEqual({
      version: 1, projectId: 'project-2', status: 'completed', showArchived: true, showBlockedTasks: false, showWithoutInteraction: false,
    });
    useViewFilterStore.getState().setImplementShowArchived(false);
    expect(useViewFilterStore.getState().implement.status).toBe('completed');
  });

  it('preserves future snoozes across reloads and filter resets', async () => {
    await useViewFilterStore.getState().hydrate();
    const until = Date.now() + 60_000;
    useViewFilterStore.getState().setImplementTaskSnooze('task', until);
    useViewFilterStore.getState().setImplementTaskSnooze('indefinite', INDEFINITE_TASK_SNOOZE);
    useViewFilterStore.getState().setImplementTaskSnooze('expired', Date.now() - 1);
    useViewFilterStore.getState().setImplementSnoozeShortcut(180);
    useViewFilterStore.getState().resetImplementFilters();
    await waitForViewFilterPersistence();
    resetInMemoryStore();
    await useViewFilterStore.getState().hydrate();
    expect(useViewFilterStore.getState().implement.snoozedUntilByTaskId).toEqual({ task: until, indefinite: INDEFINITE_TASK_SNOOZE });
    expect(useViewFilterStore.getState().implement.snoozeShortcutMinutes).toBe(180);
  });

  it('remembers independent visibility filters and resets them with the other filters', async () => {
    await useViewFilterStore.getState().hydrate();
    expect(useViewFilterStore.getState().implement.showBlockedTasks).toBe(false);
    useViewFilterStore.getState().setImplementShowBlockedTasks(true);
    useViewFilterStore.getState().setImplementShowWithoutInteraction(true);
    useViewFilterStore.getState().setImplementStatusFilter('completed');
    await waitForViewFilterPersistence();
    resetInMemoryStore();
    await useViewFilterStore.getState().hydrate();
    expect(useViewFilterStore.getState().implement).toMatchObject({ showBlockedTasks: true, showWithoutInteraction: true, status: 'completed' });
    useViewFilterStore.getState().resetImplementFilters();
    await waitForViewFilterPersistence();
    expect(useViewFilterStore.getState().implement).toEqual(DEFAULT_IMPLEMENT_VIEW_FILTERS);
  });

  it('migrates the previous all-tasks option without overwriting explicit new filters', () => {
    expect(normalizeImplementViewFilters({ version: 1, showAllTasks: true })).toMatchObject({ showBlockedTasks: true, showWithoutInteraction: false });
    expect(normalizeImplementViewFilters({ version: 1, showAllTasks: true, showBlockedTasks: false, showWithoutInteraction: false })).toMatchObject({ showBlockedTasks: false, showWithoutInteraction: false });
  });

  it('starts with actionable tasks and preserves an explicit choice to show background activity', () => {
    expect(DEFAULT_IMPLEMENT_VIEW_FILTERS.showWithoutInteraction).toBe(false);
    for (const value of [undefined, { version: 1 }, { version: 1, showWithoutInteraction: 'yes' }]) {
      expect(normalizeImplementViewFilters(value).showWithoutInteraction).toBe(false);
    }
    expect(normalizeImplementViewFilters({ version: 1, showWithoutInteraction: true }).showWithoutInteraction).toBe(true);
  });

  it('sanitizes invalid current values and safely rejects an old version', () => {
    expect(normalizeImplementViewFilters({
      version: 1,
      projectId: '',
      status: 'unknown',
      showArchived: 'yes',
    })).toEqual(DEFAULT_IMPLEMENT_VIEW_FILTERS);
    expect(normalizeImplementViewFilters({
      version: 0,
      projectId: 'project-2',
      status: 'completed',
      showArchived: true,
      showBlockedTasks: false, showWithoutInteraction: false,
    })).toEqual(DEFAULT_IMPLEMENT_VIEW_FILTERS);
    expect(normalizeArchivedViewFilter(
      { version: 0, showArchived: true },
      DEFAULT_ARCHITECT_VIEW_FILTERS,
    )).toEqual(DEFAULT_ARCHITECT_VIEW_FILTERS);
  });

  it('repairs invalid and old persisted values during hydration', async () => {
    await savePreference(PREF_KEYS.IMPLEMENT_VIEW_FILTERS, {
      version: 1,
      projectId: '',
      status: 'unknown',
      showArchived: 'yes',
    });
    await savePreference(PREF_KEYS.ARCHITECT_VIEW_FILTERS, {
      version: 0,
      showArchived: true,
    });
    await savePreference(PREF_KEYS.CHAT_VIEW_FILTERS, {
      version: 1,
      showArchived: 'yes',
    });

    resetInMemoryStore();
    await useViewFilterStore.getState().hydrate();
    await waitForViewFilterPersistence();

    expect(useViewFilterStore.getState()).toMatchObject({
      implement: DEFAULT_IMPLEMENT_VIEW_FILTERS,
      architect: DEFAULT_ARCHITECT_VIEW_FILTERS,
      chat: DEFAULT_CHAT_VIEW_FILTERS,
    });
    expect(await loadPersistedPreference<ImplementViewFilters>(PREF_KEYS.IMPLEMENT_VIEW_FILTERS))
      .toEqual(DEFAULT_IMPLEMENT_VIEW_FILTERS);
    expect(await loadPersistedPreference<ArchivedViewFilter>(PREF_KEYS.ARCHITECT_VIEW_FILTERS))
      .toEqual(DEFAULT_ARCHITECT_VIEW_FILTERS);
    expect(await loadPersistedPreference<ArchivedViewFilter>(PREF_KEYS.CHAT_VIEW_FILTERS))
      .toEqual(DEFAULT_CHAT_VIEW_FILTERS);
  });

  it('keeps a user mutation made while hydration is in flight', async () => {
    const writes: Array<{ key: string; value: unknown }> = [];
    let resolveSnapshot!: (value: unknown) => void;
    const snapshotPromise = new Promise((resolve) => {
      resolveSnapshot = resolve;
    });
    installTauriRuntimeMock(mock(async (command, payload) => {
      if (command === 'state_get_snapshot') return snapshotPromise;
      if (command === 'state_set_value') {
        writes.push({
          key: String(payload?.key),
          value: payload?.value,
        });
        return {
          schemaVersion: 1,
          values: { [String(payload?.key)]: payload?.value },
        };
      }
      return undefined;
    }));

    resetInMemoryStore();
    const hydration = useViewFilterStore.getState().hydrate();
    await Promise.resolve();
    useViewFilterStore.getState().setImplementStatusFilter('completed');
    useViewFilterStore.getState().setImplementShowBlockedTasks(true);
    useViewFilterStore.getState().setImplementShowWithoutInteraction(true);
    resolveSnapshot({
      schemaVersion: 1,
      values: {
        [PREF_KEYS.IMPLEMENT_VIEW_FILTERS]: {
          version: 1,
          projectId: 'project-2',
          status: 'completed',
          showArchived: true,
        },
      },
    });
    await hydration;
    await waitForViewFilterPersistence();

    expect(useViewFilterStore.getState().implement).toEqual({
      version: 1,
      projectId: 'project-2',
      status: 'completed',
      showArchived: true,
      showBlockedTasks: true, showWithoutInteraction: true,
    });
    expect(writes.at(-1)).toEqual({
      key: PREF_KEYS.IMPLEMENT_VIEW_FILTERS,
      value: {
        version: 1,
        projectId: 'project-2',
        status: 'completed',
        showArchived: true,
        showBlockedTasks: true, showWithoutInteraction: true,
      },
    });
  });

  it('does not rehydrate over an in-flight persisted mutation', async () => {
    let resolveWrite!: (value: unknown) => void;
    const writePromise = new Promise((resolve) => {
      resolveWrite = resolve;
    });
    installTauriRuntimeMock(mock(async (command) => {
      if (command === 'state_set_value') return writePromise;
      if (command === 'state_get_snapshot') {
        return {
          schemaVersion: 1,
          values: {
            [PREF_KEYS.IMPLEMENT_VIEW_FILTERS]: {
              version: 1,
              projectId: 'project-2',
              status: 'completed',
              showArchived: true,
            },
          },
        };
      }
      return undefined;
    }));
    useViewFilterStore.setState({
      implement: {
        version: 1,
        projectId: 'project-2',
        status: 'completed',
        showArchived: true,
        showBlockedTasks: false, showWithoutInteraction: false,
      },
      isHydrated: true,
    });

    useViewFilterStore.getState().setImplementStatusFilter('snoozed');
    await useViewFilterStore.getState().hydrate();

    expect(useViewFilterStore.getState().implement).toEqual({
      version: 1,
      projectId: 'project-2',
      status: 'snoozed',
      showArchived: true,
      showBlockedTasks: false, showWithoutInteraction: false,
    });
    resolveWrite({
      schemaVersion: 1,
      values: {
        [PREF_KEYS.IMPLEMENT_VIEW_FILTERS]: useViewFilterStore.getState().implement,
      },
    });
    await waitForViewFilterPersistence();
  });

  it('retries failed hydration and merges edits made before the successful retry', async () => {
    let failRead = true;
    const writes: unknown[] = [];
    installTauriRuntimeMock(mock(async (command, payload) => {
      if (command === 'state_get_snapshot') {
        if (failRead) throw new Error('temporary read failure');
        return { schemaVersion: 1, values: {
          [PREF_KEYS.IMPLEMENT_VIEW_FILTERS]: { version: 1, projectId: 'project-persisted', status: 'completed', showArchived: true },
          [PREF_KEYS.ARCHITECT_VIEW_FILTERS]: { version: 1, showArchived: true },
          [PREF_KEYS.CHAT_VIEW_FILTERS]: { version: 1, showArchived: true },
        } };
      }
      if (command === 'state_set_value') {
        writes.push(payload?.value);
        return { schemaVersion: 1, values: { [String(payload?.key)]: payload?.value } };
      }
      return undefined;
    }));
    await useViewFilterStore.getState().hydrate();
    expect(useViewFilterStore.getState().isHydrated).toBe(false);
    useViewFilterStore.getState().setImplementStatusFilter('snoozed');
    await waitForViewFilterPersistence();
    expect(writes).toHaveLength(0);
    failRead = false;
    await useViewFilterStore.getState().hydrate();
    await waitForViewFilterPersistence();
    expect(useViewFilterStore.getState()).toMatchObject({
      isHydrated: true,
      implement: { version: 1, projectId: 'project-persisted', status: 'snoozed', showArchived: true },
      architect: { version: 1, showArchived: true },
      chat: { version: 1, showArchived: true },
    });
    expect(writes).toContainEqual(useViewFilterStore.getState().implement);
  });

  it('resets a project filter that no longer exists', () => {
    expect(resolveAvailableProjectFilter('project-2', ['project-1']))
      .toBe(DEFAULT_IMPLEMENT_VIEW_FILTERS.projectId);
    expect(resolveAvailableProjectFilter('project-2', ['project-1', 'project-2']))
      .toBe('project-2');
  });

  it('persists reset values for every mode', async () => {
    useViewFilterStore.getState().setImplementProjectFilter('project-2');
    useViewFilterStore.getState().setImplementStatusFilter('completed');
    useViewFilterStore.getState().setImplementShowArchived(true);
    useViewFilterStore.getState().setArchitectShowArchived(true);
    useViewFilterStore.getState().setChatShowArchived(true);

    useViewFilterStore.getState().resetImplementFilters();
    useViewFilterStore.getState().resetArchitectFilters();
    useViewFilterStore.getState().resetChatFilters();
    await waitForViewFilterPersistence();

    expect(await loadPersistedPreference<ImplementViewFilters>(PREF_KEYS.IMPLEMENT_VIEW_FILTERS))
      .toEqual(DEFAULT_IMPLEMENT_VIEW_FILTERS);
    expect(await loadPersistedPreference<ArchivedViewFilter>(PREF_KEYS.ARCHITECT_VIEW_FILTERS))
      .toEqual(DEFAULT_ARCHITECT_VIEW_FILTERS);
    expect(await loadPersistedPreference<ArchivedViewFilter>(PREF_KEYS.CHAT_VIEW_FILTERS))
      .toEqual(DEFAULT_CHAT_VIEW_FILTERS);
  });

  it('serializes rapid writes and leaves the latest value durable', async () => {
    useViewFilterStore.getState().setImplementStatusFilter('snoozed');
    useViewFilterStore.getState().setImplementStatusFilter('completed');
    useViewFilterStore.getState().setImplementStatusFilter('in_progress');
    await waitForViewFilterPersistence();

    expect(await loadPersistedPreference<ImplementViewFilters>(PREF_KEYS.IMPLEMENT_VIEW_FILTERS))
      .toEqual({
        version: 1,
        projectId: DEFAULT_IMPLEMENT_VIEW_FILTERS.projectId,
        status: 'in_progress',
        showArchived: false,
        showBlockedTasks: false, showWithoutInteraction: false,
      });
  });
});
