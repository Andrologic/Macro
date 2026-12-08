import type { LifecycleContext } from '../types/lifecycle';
import { create } from 'zustand';
import {
  loadPersistedPreference,
  type PrefKey,
  PREF_KEYS,
  savePreference,
} from '../services/preferences';
import {
  DEFAULT_ARCHITECT_VIEW_FILTERS,
  DEFAULT_CHAT_VIEW_FILTERS,
  DEFAULT_IMPLEMENT_VIEW_FILTERS,
  normalizeArchivedViewFilter,
  normalizeImplementViewFilters,
  type ArchivedViewFilter,
  type ImplementViewFilters,
  type TaskQueueStatusFilter,
} from '../services/viewFilterPreferences';

const jsonEqual = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

type FilterField =
  | 'implementProjectId'
  | 'implementStatus'
  | 'implementSnoozes'
  | 'implementSnoozeShortcut'
  | 'implementShowArchived'
  | 'implementShowBlockedTasks'
  | 'implementShowWithoutInteraction'
  | 'architectShowArchived'
  | 'chatShowArchived';

const mutationVersions: Record<FilterField, number> = {
  implementProjectId: 0,
  implementStatus: 0,
  implementSnoozes: 0,
  implementSnoozeShortcut: 0,
  implementShowArchived: 0,
  implementShowBlockedTasks: 0,
  implementShowWithoutInteraction: 0,
  architectShowArchived: 0,
  chatShowArchived: 0,
};
let hydrationVersions: Record<FilterField, number> | null = null;
let hydrationPromise: Promise<void> | null = null;
const persistenceQueues = new Map<PrefKey, Promise<void>>();

interface ViewFilterStore {
  implement: ImplementViewFilters;
  architect: ArchivedViewFilter;
  chat: ArchivedViewFilter;
  isHydrated: boolean;
  hydrate: (context?: LifecycleContext) => Promise<void>;
  setImplementProjectFilter: (projectId: string) => void;
  setImplementStatusFilter: (status: TaskQueueStatusFilter) => void;
  setImplementTaskSnooze: (taskId: string, until: number | null) => void;
  setImplementSnoozeShortcut: (minutes: number | null) => void;
  setImplementShowArchived: (showArchived: boolean) => void;
  setImplementShowBlockedTasks: (showBlockedTasks: boolean) => void;
  setImplementShowWithoutInteraction: (showWithoutInteraction: boolean) => void;
  resetImplementFilters: () => void;
  setArchitectShowArchived: (showArchived: boolean) => void;
  resetArchitectFilters: () => void;
  setChatShowArchived: (showArchived: boolean) => void;
  resetChatFilters: () => void;
}

const persist = <T,>(key: PrefKey, value: T): void => {
  const previous = persistenceQueues.get(key) ?? Promise.resolve();
  const operation = previous
    .catch(() => undefined)
    .then(() => savePreference(key, value));
  persistenceQueues.set(key, operation);
  void operation
    .finally(() => {
      if (persistenceQueues.get(key) === operation) {
        persistenceQueues.delete(key);
      }
    })
    .catch(() => undefined);
};

export const waitForViewFilterPersistence = async (): Promise<void> => {
  for (;;) {
    const pendingHydration = hydrationPromise;
    if (pendingHydration) {
      await pendingHydration.catch(() => undefined);
    }
    await Promise.resolve();
    const operations = Array.from(
      persistenceQueues.values(),
      (operation) => operation.catch(() => undefined),
    );
    if (!hydrationPromise && operations.length === 0) return;
    await Promise.all(operations);
  }
};

export const useViewFilterStore = create<ViewFilterStore>((set, get) => {
  const updateImplement = (
    changedFields: FilterField[],
    update: (current: ImplementViewFilters) => ImplementViewFilters,
  ) => {
    const pendingHydration = get().isHydrated ? null : get().hydrate();
    changedFields.forEach((field) => {
      mutationVersions[field] += 1;
    });
    set((state) => ({ implement: update(state.implement) }));
    // Successful hydration persists the merged state, including these edits.
    if (pendingHydration) return;
    persist(PREF_KEYS.IMPLEMENT_VIEW_FILTERS, get().implement);
  };

  const updateArchitect = (next: ArchivedViewFilter) => {
    const pendingHydration = get().isHydrated ? null : get().hydrate();
    mutationVersions.architectShowArchived += 1;
    set({ architect: next });
    // Successful hydration persists the merged state, including these edits.
    if (pendingHydration) return;
    persist(PREF_KEYS.ARCHITECT_VIEW_FILTERS, next);
  };

  const updateChat = (next: ArchivedViewFilter) => {
    const pendingHydration = get().isHydrated ? null : get().hydrate();
    mutationVersions.chatShowArchived += 1;
    set({ chat: next });
    // Successful hydration persists the merged state, including these edits.
    if (pendingHydration) return;
    persist(PREF_KEYS.CHAT_VIEW_FILTERS, next);
  };

  return {
    implement: { ...DEFAULT_IMPLEMENT_VIEW_FILTERS },
    architect: { ...DEFAULT_ARCHITECT_VIEW_FILTERS },
    chat: { ...DEFAULT_CHAT_VIEW_FILTERS },
    isHydrated: false,
    hydrate: async (context) => {
      if (context?.isActive() === false) return;
      if (get().isHydrated) return;
      if (hydrationPromise) return hydrationPromise;

      // Keep the first baseline across retries so local edits survive a failed read.
      hydrationVersions ??= { ...mutationVersions };
      const versions = hydrationVersions;
      hydrationPromise = Promise.all([
        loadPersistedPreference(PREF_KEYS.IMPLEMENT_VIEW_FILTERS),
        loadPersistedPreference(PREF_KEYS.ARCHITECT_VIEW_FILTERS),
        loadPersistedPreference(PREF_KEYS.CHAT_VIEW_FILTERS),
      ])
        .then(([persistedImplement, persistedArchitect, persistedChat]) => {
          if (context?.isActive() === false) return;
          const implement = normalizeImplementViewFilters(persistedImplement);
          const architect = normalizeArchivedViewFilter(
            persistedArchitect,
            DEFAULT_ARCHITECT_VIEW_FILTERS,
          );
          const chat = normalizeArchivedViewFilter(
            persistedChat,
            DEFAULT_CHAT_VIEW_FILTERS,
          );

          set((state) => ({
            implement: {
              ...(mutationVersions.implementSnoozes === versions.implementSnoozes
                ? implement.snoozedUntilByTaskId && { snoozedUntilByTaskId: implement.snoozedUntilByTaskId }
                : state.implement.snoozedUntilByTaskId && { snoozedUntilByTaskId: state.implement.snoozedUntilByTaskId }),
              ...(mutationVersions.implementSnoozeShortcut === versions.implementSnoozeShortcut
                ? implement.snoozeShortcutMinutes && { snoozeShortcutMinutes: implement.snoozeShortcutMinutes }
                : state.implement.snoozeShortcutMinutes && { snoozeShortcutMinutes: state.implement.snoozeShortcutMinutes }),
              version: 1,
              projectId:
                mutationVersions.implementProjectId === versions.implementProjectId
                  ? implement.projectId
                  : state.implement.projectId,
              status:
                mutationVersions.implementStatus === versions.implementStatus
                  ? implement.status
                  : state.implement.status,
              showArchived:
                mutationVersions.implementShowArchived === versions.implementShowArchived
                  ? implement.showArchived
                  : state.implement.showArchived,
              showWithoutInteraction:
                mutationVersions.implementShowWithoutInteraction === versions.implementShowWithoutInteraction
                  ? implement.showWithoutInteraction
                  : state.implement.showWithoutInteraction,
              showBlockedTasks:
                mutationVersions.implementShowBlockedTasks === versions.implementShowBlockedTasks
                  ? implement.showBlockedTasks
                  : state.implement.showBlockedTasks,
            },
            architect: mutationVersions.architectShowArchived === versions.architectShowArchived
              ? architect
              : state.architect,
            chat: mutationVersions.chatShowArchived === versions.chatShowArchived
              ? chat
              : state.chat,
            isHydrated: true,
          }));

          if (
            mutationVersions.implementProjectId !== versions.implementProjectId ||
            mutationVersions.implementStatus !== versions.implementStatus ||
            mutationVersions.implementSnoozes !== versions.implementSnoozes ||
            mutationVersions.implementSnoozeShortcut !== versions.implementSnoozeShortcut ||
            mutationVersions.implementShowArchived !== versions.implementShowArchived ||
            mutationVersions.implementShowBlockedTasks !== versions.implementShowBlockedTasks ||
            mutationVersions.implementShowWithoutInteraction !== versions.implementShowWithoutInteraction ||
            (persistedImplement !== undefined && !jsonEqual(persistedImplement, implement))
          ) {
            persist(PREF_KEYS.IMPLEMENT_VIEW_FILTERS, get().implement);
          }
          if (
            mutationVersions.architectShowArchived !== versions.architectShowArchived ||
            (persistedArchitect !== undefined && !jsonEqual(persistedArchitect, architect))
          ) {
            persist(PREF_KEYS.ARCHITECT_VIEW_FILTERS, get().architect);
          }
          if (
            mutationVersions.chatShowArchived !== versions.chatShowArchived ||
            (persistedChat !== undefined && !jsonEqual(persistedChat, chat))
          ) {
            persist(PREF_KEYS.CHAT_VIEW_FILTERS, get().chat);
          }
          hydrationVersions = null;
        })
        .catch((error: unknown) => {
          if (context?.isActive() === false) return;
          console.warn('View filters could not be hydrated; a later hydration can retry.', error);
        })
        .finally(() => {
          hydrationPromise = null;
        });

      return hydrationPromise;
    },
    setImplementProjectFilter: (projectId) => {
      updateImplement(['implementProjectId'], (current) =>
        normalizeImplementViewFilters({ ...current, projectId }));
    },
    setImplementStatusFilter: (status) => {
      updateImplement(['implementStatus'], (current) =>
        normalizeImplementViewFilters({ ...current, status }));
    },
    setImplementTaskSnooze: (taskId, until) => updateImplement(['implementSnoozes'], (current) => {
      const snoozes = { ...current.snoozedUntilByTaskId };
      if (until === null) delete snoozes[taskId];
      else snoozes[taskId] = until;
      return normalizeImplementViewFilters({ ...current, snoozedUntilByTaskId: snoozes });
    }),
    setImplementSnoozeShortcut: (minutes) => updateImplement(['implementSnoozeShortcut'], (current) =>
      normalizeImplementViewFilters({ ...current, snoozeShortcutMinutes: minutes })),
    setImplementShowArchived: (showArchived) => {
      updateImplement(
        ['implementShowArchived'],
        (current) => ({ ...current, showArchived }),
      );
    },
    setImplementShowBlockedTasks: (showBlockedTasks) => updateImplement(
      ['implementShowBlockedTasks'],
      (current) => ({ ...current, showBlockedTasks }),
    ),
    setImplementShowWithoutInteraction: (showWithoutInteraction) => updateImplement(
      ['implementShowWithoutInteraction'],
      (current) => ({ ...current, showWithoutInteraction }),
    ),
    resetImplementFilters: () => updateImplement(
      ['implementProjectId', 'implementStatus', 'implementShowArchived', 'implementShowBlockedTasks', 'implementShowWithoutInteraction'],
      ({ snoozedUntilByTaskId, snoozeShortcutMinutes }) => ({
        ...DEFAULT_IMPLEMENT_VIEW_FILTERS,
        ...(snoozedUntilByTaskId && { snoozedUntilByTaskId }),
        ...(snoozeShortcutMinutes && { snoozeShortcutMinutes }),
      }),
    ),
    setArchitectShowArchived: (showArchived) => {
      updateArchitect({ version: 1, showArchived });
    },
    resetArchitectFilters: () => updateArchitect({ ...DEFAULT_ARCHITECT_VIEW_FILTERS }),
    setChatShowArchived: (showArchived) => {
      updateChat({ version: 1, showArchived });
    },
    resetChatFilters: () => updateChat({ ...DEFAULT_CHAT_VIEW_FILTERS }),
  };
});
