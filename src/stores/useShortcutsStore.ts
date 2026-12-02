import { type LifecycleContext } from '../services/lifecycleScope';
import { create } from 'zustand';
import { ShortcutId } from '../shortcuts/catalog';
import { normalizeBinding } from '../shortcuts/utils';
import { commandRegistry, shortcutsCanConflict } from '../shortcuts/runtime';
import { loadPreference, PREF_KEYS, savePreference } from '../services/preferences';

type ShortcutBindings = Record<ShortcutId, string | null>;
export type PromptHistoryNavigationMode = 'contextual_arrows' | 'shortcut_only';
export type ActiveTurnSendBehavior = 'steer' | 'queue';

interface ShortcutsStore {
  bindings: ShortcutBindings;
  promptHistoryNavigationMode: PromptHistoryNavigationMode;
  activeTurnSendBehavior: ActiveTurnSendBehavior;
  isLoaded: boolean;
  initialize: (lifecycle?: LifecycleContext) => Promise<void>;
  setBinding: (id: ShortcutId, binding: string | null) => void;
  setPromptHistoryNavigationMode: (mode: PromptHistoryNavigationMode) => void;
  setActiveTurnSendBehavior: (behavior: ActiveTurnSendBehavior) => void;
  resetBinding: (id: ShortcutId) => void;
  resetAll: () => void;
}

const buildNormalizedDefaults = (): ShortcutBindings => {
  const normalized: Partial<ShortcutBindings> = {};
  commandRegistry.all().forEach(({ id, definition }) => {
    normalized[id] = definition.defaultBinding
      ? normalizeBinding(definition.defaultBinding)
      : null;
  });
  return normalized as ShortcutBindings;
};

const persistBindings = async (bindings: ShortcutBindings) => {
  await savePreference(PREF_KEYS.SHORTCUT_BINDINGS, bindings);
};

const hasBindingConflict = (bindings: ShortcutBindings, id: ShortcutId, binding: string | null): boolean =>
  Boolean(binding) && commandRegistry.all().some((other) =>
    other.id !== id &&
    bindings[other.id] === binding &&
    shortcutsCanConflict(id, other.id)
  );

export const useShortcutsStore = create<ShortcutsStore>((set) => {
  const mutations = { bindings: 0, navigation: 0, send: 0 };

  return {
    bindings: buildNormalizedDefaults(),
    promptHistoryNavigationMode: 'contextual_arrows',
    activeTurnSendBehavior: 'steer',
    isLoaded: false,

    initialize: async (lifecycle) => {
      lifecycle?.assertActive();
      const defaults = buildNormalizedDefaults();
      const versionAtStart = { ...mutations };
      try {
        const [rawStored, rawNavigationMode, rawActiveTurnSendBehavior] = await Promise.all([
          loadPreference<Record<string, unknown>>(PREF_KEYS.SHORTCUT_BINDINGS),
          loadPreference<string>(PREF_KEYS.PROMPT_HISTORY_NAV_MODE),
          loadPreference<string>(PREF_KEYS.ACTIVE_TURN_SEND_BEHAVIOR),
        ]);
        lifecycle?.assertActive();
        const stored = rawStored && typeof rawStored === 'object' ? rawStored : {};
        const promptHistoryNavigationMode: PromptHistoryNavigationMode =
          rawNavigationMode === 'shortcut_only' ? 'shortcut_only' : 'contextual_arrows';
        const activeTurnSendBehavior: ActiveTurnSendBehavior =
          rawActiveTurnSendBehavior === 'queue' ? 'queue' : 'steer';

        const merged: ShortcutBindings = buildNormalizedDefaults();
        Object.keys(stored).forEach((id) => {
          const value = stored[id];
          if (value === null) {
            merged[id as ShortcutId] = null;
          } else if (typeof value === 'string') {
            merged[id as ShortcutId] = normalizeBinding(value);
          }
        });

        set({
          ...(mutations.bindings === versionAtStart.bindings ? { bindings: merged } : {}),
          ...(mutations.navigation === versionAtStart.navigation ? { promptHistoryNavigationMode } : {}),
          ...(mutations.send === versionAtStart.send ? { activeTurnSendBehavior } : {}),
          isLoaded: true,
        });
      } catch {
        lifecycle?.assertActive();
        set({
          ...(mutations.bindings === versionAtStart.bindings ? { bindings: defaults } : {}),
          ...(mutations.navigation === versionAtStart.navigation ? { promptHistoryNavigationMode: 'contextual_arrows' as const } : {}),
          isLoaded: true,
        });
      }
    },

    setBinding: (id, binding) => {
      if (!commandRegistry.all().some((entry) => entry.id === id)) return;
      set((state) => {
        const normalized = binding ? normalizeBinding(binding) : null;
        if (hasBindingConflict(state.bindings, id, normalized)) {
          return state;
        }
        mutations.bindings += 1;
        const nextBindings = {
          ...state.bindings,
          [id]: normalized,
        };
        void persistBindings(nextBindings);
        return { bindings: nextBindings };
      });
    },

    setPromptHistoryNavigationMode: (mode) => {
      mutations.navigation += 1;
      void savePreference(PREF_KEYS.PROMPT_HISTORY_NAV_MODE, mode);
      set({ promptHistoryNavigationMode: mode });
    },

    setActiveTurnSendBehavior: (behavior) => {
      mutations.send += 1;
      void savePreference(PREF_KEYS.ACTIVE_TURN_SEND_BEHAVIOR, behavior);
      set({ activeTurnSendBehavior: behavior });
    },

    resetBinding: (id) => {
      if (!commandRegistry.all().some((entry) => entry.id === id)) return;
      set((state) => {
        const defaultBinding = commandRegistry.all().find((entry) => entry.id === id)?.definition.defaultBinding;
        const nextBinding = defaultBinding ? normalizeBinding(defaultBinding) : null;
        if (hasBindingConflict(state.bindings, id, nextBinding)) {
          return state;
        }
        mutations.bindings += 1;
        const nextBindings = {
          ...state.bindings,
          [id]: nextBinding,
        };
        void persistBindings(nextBindings);
        return { bindings: nextBindings };
      });
    },

    resetAll: () => {
      mutations.bindings += 1;
      mutations.navigation += 1;
      mutations.send += 1;
      const nextBindings = { ...useShortcutsStore.getState().bindings, ...buildNormalizedDefaults() };
      void Promise.all([
        persistBindings(nextBindings),
        savePreference(PREF_KEYS.PROMPT_HISTORY_NAV_MODE, 'contextual_arrows'),
        savePreference(PREF_KEYS.ACTIVE_TURN_SEND_BEHAVIOR, 'steer'),
      ]);
      set({ bindings: nextBindings, promptHistoryNavigationMode: 'contextual_arrows', activeTurnSendBehavior: 'steer' });
    },
  };
});

// Keep custom bindings across removal/re-registration, including explicit nulls.
commandRegistry.subscribe(() => {
  const { bindings } = useShortcutsStore.getState();
  useShortcutsStore.setState({ bindings: { ...buildNormalizedDefaults(), ...bindings } });
});
