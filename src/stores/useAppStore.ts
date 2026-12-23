import { confirmedBlueprintDraft, useArchitectLibraryStore } from "./useArchitectLibraryStore";
import { architectLibrary } from "../services/ipc/architectLibrary";
import { type LifecycleContext } from '../services/lifecycleScope';
import type { SettingsTab } from '../domains/shell/settings';
import { isWorkspaceMode as isAppMode, workspaceDefinitions } from '../domains/shell/workspace';
import { create } from "zustand";
import { useChatStore } from "./useChatStore";
import {
  AppMode,
  CodeOverflowMode,
} from "../types";
import { toServiceError } from "../services/contracts/errors";
import { clampUiZoomLevel } from "../utils/uiZoom";
import {
  loadPreference,
  purgeLegacyImplementExecutionModePreference,
  savePreference,
  savePreferenceDebounced,
  PREF_KEYS,
} from "../services/preferences";
import {
  sanitizeNotificationChannelMode,
  sanitizeNotificationChannelModes,
  type NotificationCategory,
  type NotificationChannelMode,
  type NotificationChannelModes,
} from "../services/notificationChannels";

export type { SettingsTab } from '../domains/shell/settings';
export type UiZoomMode = "auto" | "override";

const normalizeCodeOverflowMode = (
  value: CodeOverflowMode | string | null | undefined,
): CodeOverflowMode =>
  value === "horizontal_scroll" ? "horizontal_scroll" : "wrap";

const INITIAL_NOTIFICATION_CHANNEL_MODES: NotificationChannelModes = {
  task_attention_required: "both",
  task_run_completed: "desktop",
  task_completed: "both",
  git_sync_completed: "desktop",
  git_sync_attention_required: "both",
};

interface AppStore {
  mode: AppMode;
  isLoading: boolean;
  lastError: string | null;
  settingsOpen: boolean;
  activeSettingsTab: SettingsTab; // Added
  activeThemeId: string;
  leftPanelWidth: number;
  architectLeftPanelWidth: number;
  rightPanelWidth: number;
  isLeftPanelOpen: boolean;
  isRightPanelOpen: boolean;
  enabledModes: AppMode[];
  uiZoomMode: UiZoomMode;
  uiZoomLevel: number;
  codeOverflowMode: CodeOverflowMode;
  inAppNotificationsEnabled: boolean;
  notificationChannelModes: NotificationChannelModes;
  setMode: (mode: AppMode) => void;
  setTheme: (themeId: string) => void;
  setEnabledModes: (modes: AppMode[]) => void;
  setUiZoomMode: (mode: UiZoomMode) => void;
  setUiZoomLevel: (level: number) => void;
  setCodeOverflowMode: (mode: CodeOverflowMode) => void;
  setNotificationChannelMode: (
    category: NotificationCategory,
    mode: NotificationChannelMode,
  ) => void;
  setInAppNotificationsEnabled: (enabled: boolean) => void;
  openBlueprintConversation: (conversationId: string) => Promise<boolean>;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTab) => void;
  setLeftPanelWidth: (width: number) => void;
  setArchitectLeftPanelWidth: (width: number) => void;
  setRightPanelWidth: (width: number) => void;
  setLeftPanelOpen: (open: boolean) => void;
  setRightPanelOpen: (open: boolean) => void;
  initialize: (lifecycle?: LifecycleContext) => Promise<void>;
  initializeCritical: (lifecycle?: LifecycleContext) => Promise<void>;
  resumeAfterInitialize: (lifecycle?: LifecycleContext) => Promise<void>;
}

export const useAppStore = create<AppStore>((set, get) => ({
  mode: "Implement",
  isLoading: false,
  lastError: null,
  settingsOpen: false,
  activeSettingsTab: "general",
  activeThemeId: "macro-dark",
  leftPanelWidth: 280,
  architectLeftPanelWidth: 320,
  rightPanelWidth: 320,
  isLeftPanelOpen: true,
  isRightPanelOpen: true,
  enabledModes: Object.values(workspaceDefinitions).map(({ semanticMode }) => semanticMode),
  uiZoomMode: "auto",
  uiZoomLevel: 1,
  codeOverflowMode: "wrap",
  inAppNotificationsEnabled: true,
  notificationChannelModes: INITIAL_NOTIFICATION_CHANNEL_MODES,

  setMode: (mode) => {
    set({ mode });
    void savePreference(PREF_KEYS.LAST_ACTIVE_MODE, mode);
    if (mode === "Architect") void useArchitectLibraryStore.getState().restoreSelection();
  },

  setTheme: (themeId) => {
    set({ activeThemeId: themeId });
    void savePreference(PREF_KEYS.THEME, themeId);
  },

  setNotificationChannelMode: (category, mode) => {
    const normalizedMode = sanitizeNotificationChannelMode(category, mode);
    set((state) => {
      const nextModes = {
        ...state.notificationChannelModes,
        [category]: normalizedMode,
      };
      void savePreference(PREF_KEYS.NOTIFICATION_CHANNEL_MODES, nextModes);
      return { notificationChannelModes: nextModes };
    });
  },

  setInAppNotificationsEnabled: (enabled) => {
    set({ inAppNotificationsEnabled: enabled });
    void savePreference(PREF_KEYS.IN_APP_NOTIFICATIONS_ENABLED, enabled);
  },

  setEnabledModes: (modes) => set({ enabledModes: modes }),

  setUiZoomMode: (mode) => {
    set({ uiZoomMode: mode });
    void savePreference(PREF_KEYS.UI_ZOOM_MODE, mode);
  },

  setUiZoomLevel: (level) => {
    const clampedLevel = clampUiZoomLevel(level);
    set({ uiZoomLevel: clampedLevel });
    void savePreference(PREF_KEYS.UI_ZOOM_LEVEL, clampedLevel);
  },

  setCodeOverflowMode: (mode) => {
    const normalizedMode = normalizeCodeOverflowMode(mode);
    set({ codeOverflowMode: normalizedMode });
    void savePreference(PREF_KEYS.CODE_OVERFLOW_MODE, normalizedMode);
  },

  openBlueprintConversation: async (conversationId): Promise<boolean> => {
    const conversation = useChatStore.getState().conversations.find(({ id }) => id === conversationId);
    if (!conversation || conversation.scope_mode !== 'Architect' || conversation.task_id) return false;
    const state = get();
    const initial = useArchitectLibraryStore.getState();
      const projects = await architectLibrary.listProjects();
      const entries = (await Promise.all(projects.map(p => architectLibrary.listBlueprints(p.id)))).flat();
      const matches = entries.filter(b => b.conversationId === conversationId);
      if (matches.length !== 1 || get().mode !== state.mode || initial !== useArchitectLibraryStore.getState()) return false;
      const match = matches[0];
      await initial.selectBlueprint(match.projectId, match.id);
      const selected = confirmedBlueprintDraft(useArchitectLibraryStore.getState());
      if (selected?.id !== match.id || selected.conversationId !== conversationId || get().mode !== state.mode) return false;
      get().setMode("Architect");
      return await useChatStore.getState().ensureConversationForCurrentMode() === conversationId;
  },

  openSettings: (tab = "general") =>
    set({ settingsOpen: true, activeSettingsTab: tab }),

  closeSettings: () => set({ settingsOpen: false }),

  setSettingsTab: (tab) => set({ activeSettingsTab: tab }),

  setLeftPanelWidth: (width) => {
    const clampedWidth = Math.max(200, Math.min(600, width));
    set({ leftPanelWidth: clampedWidth });
    savePreferenceDebounced(PREF_KEYS.LEFT_PANEL_WIDTH, clampedWidth);
  },

  setArchitectLeftPanelWidth: (width) => {
    const clampedWidth = Math.max(260, Math.min(420, width));
    set({ architectLeftPanelWidth: clampedWidth });
    savePreferenceDebounced(PREF_KEYS.ARCHITECT_LEFT_PANEL_WIDTH, clampedWidth);
  },

  setRightPanelWidth: (width) => {
    const clampedWidth = Math.max(200, Math.min(600, width));
    set({ rightPanelWidth: clampedWidth });
    savePreferenceDebounced(PREF_KEYS.RIGHT_PANEL_WIDTH, clampedWidth);
  },

  setLeftPanelOpen: (open) => {
    set({ isLeftPanelOpen: open });
    void savePreference(PREF_KEYS.IS_LEFT_PANEL_OPEN, open);
  },

  setRightPanelOpen: (open) => {
    set({ isRightPanelOpen: open });
    void savePreference(PREF_KEYS.IS_RIGHT_PANEL_OPEN, open);
  },

  initializeCritical: async (lifecycle) => {
    lifecycle?.assertActive();
    set({ isLoading: true, lastError: null });
    try {
      await purgeLegacyImplementExecutionModePreference();
      lifecycle?.assertActive();
      const [
        activeThemeId,
        leftPanelWidth,
        architectLeftPanelWidth,
        rightPanelWidth,
        isLeftPanelOpen,
        isRightPanelOpen,
        uiZoomMode,
        uiZoomLevel,
        codeOverflowMode,
        lastActiveMode,
        inAppNotificationsEnabled,
        notificationChannelModes,
      ] = await Promise.all([
        loadPreference<string>(PREF_KEYS.THEME),
        loadPreference<number>(PREF_KEYS.LEFT_PANEL_WIDTH),
        loadPreference<number>(PREF_KEYS.ARCHITECT_LEFT_PANEL_WIDTH),
        loadPreference<number>(PREF_KEYS.RIGHT_PANEL_WIDTH),
        loadPreference<boolean>(PREF_KEYS.IS_LEFT_PANEL_OPEN),
        loadPreference<boolean>(PREF_KEYS.IS_RIGHT_PANEL_OPEN),
        loadPreference<UiZoomMode>(PREF_KEYS.UI_ZOOM_MODE),
        loadPreference<number>(PREF_KEYS.UI_ZOOM_LEVEL),
        loadPreference<CodeOverflowMode>(PREF_KEYS.CODE_OVERFLOW_MODE),
        loadPreference<AppMode>(PREF_KEYS.LAST_ACTIVE_MODE),
        loadPreference<boolean>(PREF_KEYS.IN_APP_NOTIFICATIONS_ENABLED),
        loadPreference<NotificationChannelModes>(
          PREF_KEYS.NOTIFICATION_CHANNEL_MODES,
        ),
      ]);
      lifecycle?.assertActive();
      set({
        activeThemeId,
        mode: isAppMode(lastActiveMode) ? lastActiveMode : "Implement",
        leftPanelWidth,
        architectLeftPanelWidth,
        rightPanelWidth,
        isLeftPanelOpen,
        isRightPanelOpen,
        uiZoomMode: uiZoomMode === "override" ? "override" : "auto",
        uiZoomLevel: clampUiZoomLevel(uiZoomLevel),
        codeOverflowMode: normalizeCodeOverflowMode(codeOverflowMode),
        inAppNotificationsEnabled: inAppNotificationsEnabled !== false,
        notificationChannelModes: sanitizeNotificationChannelModes(
          notificationChannelModes,
        ),
        isLoading: false,
        lastError: null,
      });
    } catch (error) {
      lifecycle?.assertActive();
      set({ isLoading: false, lastError: toServiceError(error).message });
    }
  },

  resumeAfterInitialize: async (lifecycle) => {
    lifecycle?.assertActive();
    if (get().mode === "Architect") {
      await useArchitectLibraryStore.getState().restoreSelection();
    }
  },

  initialize: async (lifecycle) => {
    lifecycle?.assertActive();
    await get().initializeCritical(lifecycle);
    lifecycle?.assertActive();
    await get().resumeAfterInitialize(lifecycle);
    lifecycle?.assertActive();
  },
}));
