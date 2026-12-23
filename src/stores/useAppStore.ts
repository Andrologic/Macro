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
  ProjectGroup,
	  Project,
	  ProjectRegistry,
  ProjectGitFlowSettings,
  ProjectGitSetupCommitResult,
} from "../types";
import { services } from "../services";
import { MacroServiceError, toServiceError } from "../services/contracts/errors";
import { devLogger } from "../utils/devLogger";
import { clampUiZoomLevel } from "../utils/uiZoom";
import {
  type ProjectSwitchPolicy,
} from "../services/localProjectContext";
import * as localProjectContext from "../services/localProjectContext";
import { getDefaultProjectGitFlowSettings } from "../services/architectGitNaming";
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
import {
  getGlobalProjectById,
  getFocusedProjectIdForGroup,
  getProjectGroupByProjectId,
  resolveExplicitProjectIdForGroup,
} from "../services/globalProjects";
import {
  countProjectsInProjectRegistry,
  countProjectsInRegistry,
  formatProjectRegistryRepairSummary,
  normalizeProjectRegistry,
  type ProjectRegistryRepairReport,
  resolveCanonicalProject,
  resolveCanonicalProjectGroup,
  reconcileRememberedProjects,
} from "../services/projectRegistry";
import type { NormalizeProjectRegistryResult } from "../services/projectRegistry";
import type {
  WorkspaceMetadataRecoveryReportDto,
} from "../services/tauriIpc";

export type { SettingsTab } from '../domains/shell/settings';
export type UiZoomMode = "auto" | "override";

const normalizeCodeOverflowMode = (
  value: CodeOverflowMode | string | null | undefined,
): CodeOverflowMode =>
  value === "horizontal_scroll" ? "horizontal_scroll" : "wrap";

interface RememberedProject {
  projectId: string;
  groupId: string | null;
  name: string;
  path: string;
  lastOpenedAt: string;
}

export interface ProjectAddOperation {
  requestId: string;
  status: "running" | "cancelling";
  path: string | null;
  startedAt: number;
  canCancel: boolean;
}

const MAX_REMEMBERED_PROJECTS = 50;
let projectSwitchRequestId = 0;
let projectRegistryMutationGeneration = 0;
const upsertRememberedProject = (
  projects: RememberedProject[],
  nextProject: RememberedProject,
): RememberedProject[] => {
  const filtered = projects.filter(
    (project) =>
      project.projectId !== nextProject.projectId &&
      project.path !== nextProject.path,
  );
  return [nextProject, ...filtered].slice(0, MAX_REMEMBERED_PROJECTS);
};

const insertProjectInGroups = (
  groups: ProjectGroup[],
  project: Project,
  requestedGroupId: string | null,
): { projectGroups: ProjectGroup[]; targetGroupId: string } => {
  if (requestedGroupId) {
    const hasRequestedGroup = groups.some(
      (group) => group.id === requestedGroupId,
    );
    if (hasRequestedGroup) {
      return {
        projectGroups: groups.map((group) =>
          group.id === requestedGroupId
            ? { ...group, projects: [...group.projects, project] }
            : group,
        ),
        targetGroupId: requestedGroupId,
      };
    }
  }

  const newGroupId = `group_${Date.now()}`;
  const newGroup: ProjectGroup = {
    id: newGroupId,
    name: project.name,
    isOpen: true,
    projects: [project],
  };

  return {
    projectGroups: [...groups, newGroup],
    targetGroupId: newGroupId,
  };
};

const normalizePath = (value: string): string =>
  value.replace(/\\/g, "/").replace(/\/$/, "");

const isLegacyPlaceholderWorkspacePath = (path?: string): boolean => {
  const normalized = normalizePath(path || "");
  return normalized.startsWith("/path/to/");
};

const isImplicitWorkspaceRootPath = (path?: string): boolean => {
  const normalized = (path || "").trim().replace(/\\/g, "/");
  return normalized === "." || normalized === "./";
};

const shouldPersistProjectPath = (path?: string | null): boolean => {
  if (!path) return false;
  return !isImplicitWorkspaceRootPath(path);
};

const createProjectAddRequestId = (): string =>
  `project-add-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const persistSessionContext = async (input: {
  selectedGroupId: string | null;
  selectedProjectId: string | null;
  mode: AppMode;
}, lifecycle?: LifecycleContext): Promise<void> => {
  lifecycle?.assertActive();
  const selectionAtStart = useAppStore.getState();
  await localProjectContext.upsertLocalSessionContextState(input);
  lifecycle?.assertActive();
  const current = useAppStore.getState();
  if (current.selectedGroupId !== selectionAtStart.selectedGroupId ||
    current.selectedProjectId !== selectionAtStart.selectedProjectId ||
    current.mode !== selectionAtStart.mode) {
    await persistSessionContext({
      selectedGroupId: current.selectedGroupId,
      selectedProjectId: current.selectedProjectId,
      mode: current.mode,
    }, lifecycle);
    return;
  }
  const writes = await Promise.allSettled([
    savePreference(PREF_KEYS.LAST_SELECTED_GROUP_ID, input.selectedGroupId),
    savePreference(PREF_KEYS.LAST_SELECTED_PROJECT_ID, input.selectedProjectId),
    savePreference(PREF_KEYS.LAST_ACTIVE_MODE, input.mode),
  ]);
  lifecycle?.assertActive();
  const failed = writes.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
};

const getAllProjectsFromRegistry = (registry: ProjectRegistry): Project[] => [
  ...registry.standaloneProjects,
  ...registry.projectGroups.flatMap((group) => group.projects),
];

const getProjectGroupIdFromRegistry = (
  registry: ProjectRegistry,
  projectId: string | null | undefined,
): string | null =>
  projectId
    ? registry.projectGroups.find((group) =>
        group.projects.some((project) => project.id === projectId),
      )?.id ?? null
    : null;

const findProjectInRegistry = (
  registry: ProjectRegistry,
  projectId: string | null | undefined,
): Project | null =>
  projectId
    ? getAllProjectsFromRegistry(registry).find((project) => project.id === projectId) ?? null
    : null;

const collectProjectRegistryIds = (registryInput: ProjectRegistry | ProjectGroup[]) => {
  const registry = Array.isArray(registryInput)
    ? { standaloneProjects: [], projectGroups: registryInput }
    : registryInput;
  return {
    validGroupIds: registry.projectGroups.map((group) => group.id),
    validProjectIds: getAllProjectsFromRegistry(registry).map((project) => project.id),
  };
};

const isSelectionOnlyProjectRegistryRepair = (
  report: ProjectRegistryRepairReport,
): boolean =>
  report.repaired &&
  report.duplicatePathsRemoved === 0 &&
  report.emptyGroupsRemoved === 0 &&
  report.removedSyntheticGroups === 0 &&
  report.removedSyntheticProjects === 0 &&
  report.removedGroupIds.length === 0 &&
  report.removedProjectIds.length === 0 &&
  Boolean(report.deadSelectedGroupId || report.deadSelectedProjectId);

const formatProjectRegistryRepairSummaryForUser = (
  report: ProjectRegistryRepairReport,
  options: { suppressSelectionOnly?: boolean } = {},
): string | null => {
  if (options.suppressSelectionOnly && isSelectionOnlyProjectRegistryRepair(report)) {
    return null;
  }
  return formatProjectRegistryRepairSummary(report);
};

const logProjectRegistryAction = (
  status: "started" | "succeeded" | "failed",
  payload: Record<string, unknown>,
): void => {
  const message = {
    event: `project_registry_action_${status}`,
    at: new Date().toISOString(),
    ...payload,
  };

  if (status === "failed") {
    console.error(JSON.stringify(message));
    return;
  }

  devLogger.info(JSON.stringify(message));
};

const reconcileProjectRegistryDependencies = async (lifecycle?: LifecycleContext): Promise<void> => {
  lifecycle?.assertActive();
  while (true) {
    const state = useAppStore.getState();
    const { validGroupIds, validProjectIds } = collectProjectRegistryIds(state);
    await localProjectContext.reconcileLocalProjectRegistryState({
      validGroupIds,
      validProjectIds,
      selectedGroupId: state.selectedGroupId,
      selectedProjectId: state.selectedProjectId,
    });
    lifecycle?.assertActive();
    const current = useAppStore.getState();
    if (current.projectGroups !== state.projectGroups ||
      current.standaloneProjects !== state.standaloneProjects ||
      current.selectedGroupId !== state.selectedGroupId ||
      current.selectedProjectId !== state.selectedProjectId) continue;
    useChatStore.getState().reconcileProjectRegistry(validGroupIds, validProjectIds);
    return;
  }
};

const persistCurrentProjectContext = async (
  groupId: string,
  focusProjectId?: string | null,
  appState = useAppStore.getState(),
): Promise<void> => {
  if (!getGlobalProjectById(appState.projectGroups, groupId)) return;
  // Only the focus changes. References to former plans and tasks stay as they were stored.
  const stored = await localProjectContext.getLocalProjectContextState(groupId);
  await localProjectContext.upsertLocalProjectContextState({
    projectId: groupId,
    groupId,
    focusProjectId: focusProjectId ?? appState.selectedProjectId ?? null,
    lastPlanId: stored?.lastPlanId ?? null,
    lastTaskId: stored?.lastTaskId ?? null,
    architectConversationId: stored?.architectConversationId ?? null,
    implementConversationId: stored?.implementConversationId ?? null,
  });
};

const restoreProjectContext = async (
  groupId: string,
  preferredFocusProjectId?: string | null,
  lifecycle?: LifecycleContext,
): Promise<void> => {
  lifecycle?.assertActive();
  const appState = useAppStore.getState();
  if (!getGlobalProjectById(appState.projectGroups, groupId)) return;

  const requestId = projectSwitchRequestId;
  const isCurrent = () => projectSwitchRequestId === requestId &&
    useAppStore.getState().selectedGroupId === groupId &&
    useAppStore.getState().selectedProjectId === appState.selectedProjectId &&
    useAppStore.getState().mode === appState.mode;
  if (!isCurrent()) return;
  const context = await localProjectContext.getLocalProjectContextState(groupId);
  lifecycle?.assertActive();
  if (!isCurrent()) return;
  const nextFocusProjectId = resolveExplicitProjectIdForGroup(
    appState.projectGroups,
    groupId,
    preferredFocusProjectId ?? null,
    context,
  );
  if (useAppStore.getState().selectedProjectId !== nextFocusProjectId) {
    useAppStore.setState({ selectedProjectId: nextFocusProjectId });
  }

  await persistSessionContext({
    selectedGroupId: groupId,
    selectedProjectId: nextFocusProjectId,
    mode: useAppStore.getState().mode,
  }, lifecycle);
  lifecycle?.assertActive();
};

const POST_CREATE_HYDRATION_TIMEOUT_MS = 5_000;
const PROJECT_CREATION_TIMEOUT_MS = 30_000;
let postCreateHydrationGeneration = 0;
let postCreateHydrationTail: Promise<void> = Promise.resolve();
let latestPostCreateHydration: PostCreateHydrationContext | null = null;
let postCreateSessionPersistenceTail: Promise<void> = Promise.resolve();
let postCreateSessionPersistenceGeneration = 0;

type PostCreateHydrationInput = {
  requestId: string;
  action: string;
  standaloneProjects: Project[];
  projectGroups: ProjectGroup[];
  groupId: string | null;
  projectId: string | null;
};

type PostCreateHydrationContext = {
  generation: number;
  input: PostCreateHydrationInput;
};

const createProjectCreationDeadline = (requestId: string) => {
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      void Promise.resolve(services.cancelProjectOperation?.(requestId)).catch(() => undefined);
      reject(new MacroServiceError(
        "PROJECT_CREATION_TIMEOUT",
        `Project creation ${requestId} exceeded ${PROJECT_CREATION_TIMEOUT_MS} ms.`,
        { requestId, timeoutMs: PROJECT_CREATION_TIMEOUT_MS },
      ));
    }, PROJECT_CREATION_TIMEOUT_MS);
  });

  return {
    wait: <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, timeout]),
    dispose: () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    },
  };
};

const schedulePostCreateSessionPersistence = (input: {
  requestId: string;
  selectedGroupId: string | null;
  selectedProjectId: string | null;
  mode: AppMode;
}): void => {
  const generation = ++postCreateSessionPersistenceGeneration;
  const persistence = postCreateSessionPersistenceTail.catch(() => undefined).then(async () => {
    if (generation !== postCreateSessionPersistenceGeneration) {
      return;
    }
    await persistSessionContext(input);
  });
  postCreateSessionPersistenceTail = persistence.catch((error) => {
    logProjectRegistryAction("failed", {
      action: "post_create_session_persistence",
      requestId: input.requestId,
      error: toServiceError(error).message,
    });
  });
};

const runPostCreateHydration = async (context: PostCreateHydrationContext): Promise<void> => {
  const { generation, input } = context;
  const isCurrentHydration = (): boolean => {
    const state = useAppStore.getState();
    const targetStillExists = input.projectId
      ? Boolean(state.getProjectById(input.projectId))
      : input.groupId
        ? state.projectGroups.some((group) => group.id === input.groupId)
        : true;
    return postCreateHydrationGeneration === generation && targetStillExists;
  };
  if (!isCurrentHydration()) {
    return;
  }
  await reconcileProjectRegistryDependencies();
  if (!isCurrentHydration()) {
    return;
  }
  const state = useAppStore.getState();
  if (state.projectSwitchPolicy === "resume_per_project" && input.groupId) {
    await restoreProjectContext(input.groupId, input.projectId);
    if (!isCurrentHydration()) {
      return;
    }
  }
};

const enqueuePostCreateHydration = (
  context: PostCreateHydrationContext,
  recovery = false,
): void => {
  const { generation, input } = context;
  const queued = postCreateHydrationTail.catch(() => undefined).then(async () => {
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    const hydration = runPostCreateHydration(context);
    const recoverLatestAfterLateCompletion = () => {
      if (!timedOut || postCreateHydrationGeneration === generation) {
        return;
      }
      const latest = latestPostCreateHydration;
      if (latest && latest.generation === postCreateHydrationGeneration) {
        enqueuePostCreateHydration(latest, true);
      }
    };
    void hydration.then(
      recoverLatestAfterLateCompletion,
      recoverLatestAfterLateCompletion,
    );
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        reject(new Error(`Post-create hydration exceeded ${POST_CREATE_HYDRATION_TIMEOUT_MS} ms.`));
      }, POST_CREATE_HYDRATION_TIMEOUT_MS);
    });

    try {
      await Promise.race([hydration, timeout]);
      logProjectRegistryAction("succeeded", {
        action: `${input.action}_post_create_hydration${recovery ? "_recovery" : ""}`,
        requestId: input.requestId,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      logProjectRegistryAction("failed", {
        action: `${input.action}_post_create_hydration`,
        requestId: input.requestId,
        error: normalized.message,
      });
    } finally {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
    }
  });
  postCreateHydrationTail = queued.catch(() => undefined);
};

const schedulePostCreateHydration = (input: PostCreateHydrationInput): void => {
  const context = {
    generation: ++postCreateHydrationGeneration,
    input,
  };
  latestPostCreateHydration = context;
  enqueuePostCreateHydration(context);
};

const pruneLegacyPlaceholderWorkspaces = (groups: ProjectGroup[]): ProjectGroup[] => {
  return groups
    .map((group) => ({
      ...group,
      projects: group.projects.filter(
        (project) =>
          !isLegacyPlaceholderWorkspacePath(project.path) &&
          !isImplicitWorkspaceRootPath(project.path),
      ),
    }))
    .filter((group) => group.projects.length > 0);
};

const pruneLegacyPlaceholderStandaloneProjects = (projects: Project[]): Project[] =>
  projects.filter(
    (project) =>
      !isLegacyPlaceholderWorkspacePath(project.path) &&
      !isImplicitWorkspaceRootPath(project.path),
  );

const pruneLegacyRememberedProjects = (
  projects: RememberedProject[],
): RememberedProject[] =>
  projects.filter(
    (project) =>
      !isLegacyPlaceholderWorkspacePath(project.path) &&
      !isImplicitWorkspaceRootPath(project.path),
  );

interface AppStore {
  mode: AppMode;
	  standaloneProjects: Project[];
	  projectGroups: ProjectGroup[];
  selectedGroupId: string | null;
  selectedProjectId: string | null;
  isLoading: boolean;
  lastError: string | null;
  projectAddOperation: ProjectAddOperation | null;
  settingsOpen: boolean;
  activeSettingsTab: SettingsTab; // Added
  projectNavigatorOpen: boolean;
  projectModalOpen: boolean;
  projectModalGroupId: string | null;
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
  projectSwitchPolicy: ProjectSwitchPolicy;
  isProjectSwitching: boolean;
  inAppNotificationsEnabled: boolean;
  notificationChannelModes: NotificationChannelModes;
  recentProjects: RememberedProject[];
  macroEnabledProjects: RememberedProject[];
  projectRegistryRepairSummary: string | null;
  metadataRecoveryReport: WorkspaceMetadataRecoveryReportDto | null;
  setMode: (mode: AppMode) => void;
  setTheme: (themeId: string) => void;
  setProjectGroups: (groups: ProjectGroup[]) => void;
  setSelectedGroup: (
    groupId: string | null,
    options?: { restoreProjectContext?: boolean },
  ) => void;
  setSelectedProject: (projectId: string | null) => void;
  toggleProjectGroup: (groupId: string) => void;
  renameProjectGroup: (groupId: string, name: string) => Promise<void>;
  createProjectGroup: (name: string, projectIds: string[]) => Promise<void>;
  moveProjectToGroup: (
    projectId: string,
    groupId: string | null,
  ) => Promise<void>;
  renameProject: (projectId: string, name: string) => Promise<void>;
  archiveProjectGroup: (groupId: string) => Promise<void>;
  restoreProjectGroup: (groupId: string) => Promise<void>;
  archiveProject: (projectId: string) => Promise<void>;
  restoreProject: (projectId: string) => Promise<void>;
  removeProjectGroup: (groupId: string) => Promise<void>;
  removeProject: (projectId: string) => Promise<void>;
  debugResetProject: (projectId: string) => Promise<{
    projectId: string;
    projectName: string;
    removedRegistryEntry: boolean;
    removedTaskWorktrees: number;
    removedMetadataWorktree: boolean;
    removedMacroBranch: boolean;
    warnings: string[];
  }>;
  getProjectById: (id: string) => Project | undefined;
  setEnabledModes: (modes: AppMode[]) => void;
  setUiZoomMode: (mode: UiZoomMode) => void;
  setUiZoomLevel: (level: number) => void;
  setCodeOverflowMode: (mode: CodeOverflowMode) => void;
  setProjectSwitchPolicy: (policy: ProjectSwitchPolicy) => Promise<void>;
  setNotificationChannelMode: (
    category: NotificationCategory,
    mode: NotificationChannelMode,
  ) => void;
  setInAppNotificationsEnabled: (enabled: boolean) => void;
  switchProjectContext: (
    projectId: string | null,
    options?: SwitchProjectContextOptions,
  ) => Promise<void>;
  openBlueprintConversation: (conversationId: string) => Promise<boolean>;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTab) => void;
  openProjectNavigator: () => void;
  closeProjectNavigator: () => void;
  openProjectModal: (groupId?: string | null) => void;
  closeProjectModal: () => void;
  createProject: (data: CreateProjectData) => Promise<Project>;
  createNewProjectRepo: (
    data: CreateNewProjectRepoData,
  ) => Promise<ProjectGitSetupCommitResult>;
  cancelProjectAddOperation: (requestId: string) => Promise<void>;
  refreshProjectRegistry: () => Promise<void>;
  setLeftPanelWidth: (width: number) => void;
  setArchitectLeftPanelWidth: (width: number) => void;
  setRightPanelWidth: (width: number) => void;
  setLeftPanelOpen: (open: boolean) => void;
  setRightPanelOpen: (open: boolean) => void;
  initialize: (lifecycle?: LifecycleContext) => Promise<void>;
  initializeCritical: (lifecycle?: LifecycleContext) => Promise<void>;
  resumeAfterInitialize: (lifecycle?: LifecycleContext) => Promise<void>;
}

interface CreateProjectData {
  name: string;
  description: string;
  groupId: string | null;
  groupName?: string | null;
  path?: string;
  gitFlowSettings?: ProjectGitFlowSettings;
  directEdit?: boolean;
  requestId?: string | null;
}

interface CreateNewProjectRepoData {
  repoName: string;
  parentPath: string;
  folderName: string;
  groupId: string | null;
  groupName?: string | null;
  gitFlowSettings?: ProjectGitFlowSettings;
  requestId?: string | null;
}

interface SwitchProjectContextOptions {
  restoreProjectContext?: boolean;
}

interface ProjectRegistrySnapshot {
  normalizedRegistry: NormalizeProjectRegistryResult;
}

const loadProjectRegistrySnapshot = async (params: {
  selectedGroupId: string | null;
  selectedProjectId: string | null;
}): Promise<ProjectRegistrySnapshot> => {
  const initialSelection = useAppStore.getState();
  const { standaloneProjects, projectGroups, } =
    await services.getAppBootstrap();
  const currentSelection = useAppStore.getState();
  const selection = currentSelection.selectedGroupId !== initialSelection.selectedGroupId ||
    currentSelection.selectedProjectId !== initialSelection.selectedProjectId
    ? currentSelection : params;

  const normalizedRegistry = normalizeProjectRegistry({
    projectGroups,
    standaloneProjects: standaloneProjects ?? [],
    selectedGroupId: selection.selectedGroupId,
    selectedProjectId: selection.selectedProjectId,
  });
  if (currentSelection.selectedGroupId === null && currentSelection.selectedProjectId === null) {
    normalizedRegistry.selectedGroupId = null;
    normalizedRegistry.selectedProjectId = null;
  }
  return {
    normalizedRegistry,
  };
};

const INITIAL_NOTIFICATION_CHANNEL_MODES: NotificationChannelModes = {
  task_attention_required: "both",
  task_run_completed: "desktop",
  task_completed: "both",
  git_sync_completed: "desktop",
  git_sync_attention_required: "both",
};

export const useAppStore = create<AppStore>((set, get) => ({
  mode: "Implement",
	  standaloneProjects: [],
	  projectGroups: [],
  selectedGroupId: null,
  selectedProjectId: null,
  isLoading: false,
  lastError: null,
  projectAddOperation: null,
  settingsOpen: false,
  activeSettingsTab: "general",
  projectNavigatorOpen: false,
  projectModalOpen: false,
  projectModalGroupId: null,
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
  projectSwitchPolicy: "resume_per_project",
  isProjectSwitching: false,
  inAppNotificationsEnabled: true,
  notificationChannelModes: INITIAL_NOTIFICATION_CHANNEL_MODES,
  recentProjects: [],
  macroEnabledProjects: [],
  projectRegistryRepairSummary: null,
  metadataRecoveryReport: null,

  setMode: (mode) => {
    const previousMode = get().mode;
    if (mode !== previousMode) {
      projectSwitchRequestId += 1;
      }
    set({ mode, isProjectSwitching: false });
    void savePreference(PREF_KEYS.LAST_ACTIVE_MODE, mode);
    const { selectedGroupId, selectedProjectId } = get();
    void persistSessionContext({
      selectedGroupId,
      selectedProjectId,
      mode,
    });
    if (mode === "Architect") void useArchitectLibraryStore.getState().restoreSelection();
  },
  setTheme: (themeId) => {
    set({ activeThemeId: themeId });
    void savePreference(PREF_KEYS.THEME, themeId);
  },

  setProjectGroups: (groups) =>
    set((state) => {
	      const normalized = normalizeProjectRegistry({
	        standaloneProjects: state.standaloneProjects,
	        projectGroups: groups,
        selectedGroupId: state.selectedGroupId,
        selectedProjectId: state.selectedProjectId,
      });
      return {
	        projectGroups: normalized.projectGroups,
	        standaloneProjects: normalized.standaloneProjects,
        selectedGroupId: normalized.selectedGroupId,
        selectedProjectId: normalized.selectedProjectId,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalized.report,
        ),
      };
    }),

  setSelectedGroup: (groupId, options) => {
    const state = get();
    const previousGroupId = state.selectedGroupId;
    const previousProjectId = state.selectedProjectId;
    if (previousGroupId === groupId) {
      void persistSessionContext({
        selectedGroupId: groupId,
        selectedProjectId: previousProjectId,
        mode: state.mode,
      });
      return;
    }
    const requestId = ++projectSwitchRequestId;
    const outgoingContext = previousGroupId
      ? persistCurrentProjectContext(previousGroupId, previousProjectId, state)
      : Promise.resolve();
    postCreateHydrationGeneration += 1;
    const nextFocusProjectId = null;
    set({
      selectedGroupId: groupId,
      selectedProjectId: nextFocusProjectId,
      isProjectSwitching: false,
    });
    void (async () => {
      await outgoingContext;
      if (requestId !== projectSwitchRequestId) return;

      await persistSessionContext({
        selectedGroupId: groupId,
        selectedProjectId: nextFocusProjectId,
        mode: get().mode,
      });

      if (
        options?.restoreProjectContext !== false &&
        groupId &&
        get().projectSwitchPolicy === "resume_per_project"
      ) {
        if (requestId !== projectSwitchRequestId) return;
        await restoreProjectContext(groupId, nextFocusProjectId);
      }

      if (requestId !== projectSwitchRequestId) return;
    })().catch((error) => {
      if (requestId === projectSwitchRequestId) {
        set({ lastError: toServiceError(error).message });
      }
    });
  },

  setSelectedProject: (projectId) => {
    void get().switchProjectContext(projectId);
  },

  setProjectSwitchPolicy: async (policy) => {
    const normalized: ProjectSwitchPolicy =
      policy === "reset_on_switch" ? policy : "resume_per_project";
    set({ projectSwitchPolicy: normalized });
    await localProjectContext.setProjectSwitchPolicy(normalized);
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

  switchProjectContext: async (projectId, options) => {
    const requestId = ++projectSwitchRequestId;
    const previous = get();
    const restoreProjectContextOnSwitch =
      options?.restoreProjectContext !== false;
    const nextProjectId =
      projectId && previous.getProjectById(projectId) ? projectId : null;
    const nextGroupId = nextProjectId
      ? (previous.projectGroups.find((group) =>
          group.projects.some((project) => project.id === nextProjectId),
        )?.id ?? null)
      : previous.selectedGroupId;

    const hasSelectionChanged =
      previous.selectedProjectId !== nextProjectId ||
      previous.selectedGroupId !== nextGroupId;

    if (!hasSelectionChanged) {
      await persistSessionContext({
        selectedGroupId: previous.selectedGroupId,
        selectedProjectId: previous.selectedProjectId,
        mode: previous.mode,
      });
      return;
    }

    postCreateHydrationGeneration += 1;

    set({ isProjectSwitching: true, lastError: null });

    try {
      const isFocusChangeWithinSameGroup =
        Boolean(nextGroupId) && previous.selectedGroupId === nextGroupId;

      if (
        previous.selectedGroupId &&
        previous.selectedGroupId !== nextGroupId
      ) {
        await persistCurrentProjectContext(
          previous.selectedGroupId,
          previous.selectedProjectId,
          previous,
        );
      }

      if (requestId !== projectSwitchRequestId) return;

      const selectedProject = nextProjectId
        ? previous.getProjectById(nextProjectId)
        : null;
	      const rememberedProject =
	        selectedProject
	          ? {
	              projectId: selectedProject.id,
	              groupId: nextGroupId,
              name: selectedProject.name,
              path: selectedProject.path,
              lastOpenedAt: new Date().toISOString(),
            }
          : null;

      const nextRecentProjects = rememberedProject
        ? upsertRememberedProject(previous.recentProjects, rememberedProject)
        : previous.recentProjects;
      const nextMacroEnabledProjects = rememberedProject
        ? upsertRememberedProject(
            previous.macroEnabledProjects,
            rememberedProject,
          )
        : previous.macroEnabledProjects;

      if (isFocusChangeWithinSameGroup) {
        set({
          selectedGroupId: nextGroupId,
          selectedProjectId: nextProjectId,
          recentProjects: nextRecentProjects,
          macroEnabledProjects: nextMacroEnabledProjects,
        });

        void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
        void savePreference(
          PREF_KEYS.MACRO_ENABLED_PROJECTS,
          nextMacroEnabledProjects,
        );
        if (
          selectedProject?.path &&
          shouldPersistProjectPath(selectedProject.path)
        ) {
          void savePreference(
            PREF_KEYS.LAST_OPEN_PROJECT_PATH,
            selectedProject.path,
          );
        } else if (!nextProjectId) {
          void savePreference(PREF_KEYS.LAST_OPEN_PROJECT_PATH, null);
        }

        await persistCurrentProjectContext(nextGroupId!, nextProjectId);
        await persistSessionContext({
          selectedGroupId: nextGroupId,
          selectedProjectId: nextProjectId,
          mode: get().mode,
        });
        return;
      }

      set({
        selectedGroupId: nextGroupId,
        selectedProjectId: nextProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
      });

      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );
      if (
        selectedProject?.path &&
        shouldPersistProjectPath(selectedProject.path)
      ) {
        void savePreference(
          PREF_KEYS.LAST_OPEN_PROJECT_PATH,
          selectedProject.path,
        );
      } else {
        void savePreference(PREF_KEYS.LAST_OPEN_PROJECT_PATH, null);
      }

      await persistSessionContext({
        selectedGroupId: nextGroupId,
        selectedProjectId: nextProjectId,
        mode: get().mode,
      });

      if (requestId !== projectSwitchRequestId) return;

      if (
        restoreProjectContextOnSwitch &&
        nextGroupId &&
        get().projectSwitchPolicy === "resume_per_project"
      ) {
        await restoreProjectContext(nextGroupId, nextProjectId);
      }

    } catch (error) {
      const normalized = toServiceError(error);
      set({ lastError: normalized.message });
    } finally {
      if (requestId === projectSwitchRequestId) {
        set({ isProjectSwitching: false });
      }
    }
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

  toggleProjectGroup: (groupId) =>
    set((state) => ({
      projectGroups: state.projectGroups.map((group) =>
        group.id === groupId ? { ...group, isOpen: !group.isOpen } : group,
      ),
    })),

  renameProjectGroup: async (groupId, name) => {
    const trimmedName = name.trim();
    if (!trimmedName) return;

    set({ isLoading: true, lastError: null });
    try {
      const previousState = get();
      const requestedGroup =
        previousState.projectGroups.find((group) => group.id === groupId) ??
        null;
      logProjectRegistryAction("started", {
        action: "rename_group",
        groupId,
        beforeCount: countProjectsInRegistry(previousState.projectGroups),
      });
      const preflightSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const canonicalGroup = resolveCanonicalProjectGroup(
        preflightSnapshot.normalizedRegistry.projectGroups,
        requestedGroup,
      );

      if (!canonicalGroup) {
        const nextRecentProjects = reconcileRememberedProjects(
          preflightSnapshot.normalizedRegistry,
          get().recentProjects,
        );
        const nextMacroEnabledProjects = reconcileRememberedProjects(
          preflightSnapshot.normalizedRegistry,
          get().macroEnabledProjects,
        );
        collectProjectRegistryIds(
preflightSnapshot.normalizedRegistry
);
        const missingMessage =
          "Project group no longer exists in Macro. The registry was refreshed.";

        set({
          standaloneProjects: preflightSnapshot.normalizedRegistry.standaloneProjects,
          projectGroups: preflightSnapshot.normalizedRegistry.projectGroups,
          selectedGroupId: preflightSnapshot.normalizedRegistry.selectedGroupId,
          selectedProjectId:
            preflightSnapshot.normalizedRegistry.selectedProjectId,
          recentProjects: nextRecentProjects,
          macroEnabledProjects: nextMacroEnabledProjects,
          projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
            preflightSnapshot.normalizedRegistry.report,
          ),
          isLoading: false,
          lastError: missingMessage,
        });
        void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
        void savePreference(
          PREF_KEYS.MACRO_ENABLED_PROJECTS,
          nextMacroEnabledProjects,
        );
        await persistSessionContext({
          selectedGroupId: preflightSnapshot.normalizedRegistry.selectedGroupId,
          selectedProjectId:
            preflightSnapshot.normalizedRegistry.selectedProjectId,
          mode: get().mode,
        });
        await reconcileProjectRegistryDependencies();
        throw {
          code: "PROJECT_GROUP_NOT_FOUND",
          message: missingMessage,
          details: {
            requestedGroupId: groupId,
            repairApplied: preflightSnapshot.normalizedRegistry.report.repaired,
          },
        };
      }

      projectRegistryMutationGeneration += 1;
      await services.renameProjectGroup({
        groupId: canonicalGroup.id,
        name: trimmedName,
      });
      const postMutationSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const normalizedRegistry = postMutationSnapshot.normalizedRegistry;
      const nextRecentProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().recentProjects,
      );
      const nextMacroEnabledProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().macroEnabledProjects,
      );
      collectProjectRegistryIds(
normalizedRegistry
);

      set({
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalizedRegistry.report,
        ),
        isLoading: false,
        lastError: null,
      });
      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );
      await persistSessionContext({
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        mode: get().mode,
      });
      await reconcileProjectRegistryDependencies();
      logProjectRegistryAction("succeeded", {
        action: "rename_group",
        groupId: canonicalGroup.id,
        requestedGroupId: groupId,
        canonicalized: canonicalGroup.id !== groupId,
        afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
        repairApplied: normalizedRegistry.report.repaired,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      logProjectRegistryAction("failed", {
        action: "rename_group",
        groupId,
        error: normalized.message,
        code: normalized.code,
        details: normalized.details ?? null,
      });
      throw normalized;
    }
  },

  createProjectGroup: async (name, projectIds) => {
    const trimmedName = name.trim();
    const uniqueProjectIds = Array.from(
      new Set(projectIds.map((projectId) => projectId.trim()).filter(Boolean)),
    );
    if (!trimmedName || uniqueProjectIds.length < 2) {
      return;
    }

    set({ isLoading: true, lastError: null });
    try {
      projectRegistryMutationGeneration += 1;
      await services.createProjectGroup({
        name: trimmedName,
        projectIds: uniqueProjectIds,
      });
      await get().refreshProjectRegistry();
      logProjectRegistryAction("succeeded", {
        action: "create_group",
        projectCount: uniqueProjectIds.length,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      logProjectRegistryAction("failed", {
        action: "create_group",
        projectCount: uniqueProjectIds.length,
        error: normalized.message,
        code: normalized.code,
        details: normalized.details ?? null,
      });
      throw normalized;
    }
  },

  moveProjectToGroup: async (projectId, groupId) => {
    set({ isLoading: true, lastError: null });
    try {
      projectRegistryMutationGeneration += 1;
      await services.moveProjectToGroup({ projectId, groupId });
      await get().refreshProjectRegistry();
      logProjectRegistryAction("succeeded", {
        action: "move_project_to_group",
        projectId,
        groupId,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      logProjectRegistryAction("failed", {
        action: "move_project_to_group",
        projectId,
        groupId,
        error: normalized.message,
        code: normalized.code,
        details: normalized.details ?? null,
      });
      throw normalized;
    }
  },

  renameProject: async (projectId, name) => {
    const trimmedName = name.trim();
    if (!trimmedName) return;

    set({ isLoading: true, lastError: null });
    try {
      const previousState = get();
      const requestedProject = previousState.getProjectById(projectId) ?? null;
      logProjectRegistryAction("started", {
        action: "rename_project",
        projectId,
        beforeCount: countProjectsInRegistry(previousState.projectGroups),
      });
      const preflightSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const canonicalProject = resolveCanonicalProject(
        preflightSnapshot.normalizedRegistry,
        requestedProject,
      );

      if (!canonicalProject) {
        const nextRecentProjects = reconcileRememberedProjects(
          preflightSnapshot.normalizedRegistry,
          get().recentProjects,
        );
        const nextMacroEnabledProjects = reconcileRememberedProjects(
          preflightSnapshot.normalizedRegistry,
          get().macroEnabledProjects,
        );
        collectProjectRegistryIds(
preflightSnapshot.normalizedRegistry
);
        const missingMessage =
          "Project no longer exists in Macro. The registry was refreshed.";

        set({
          standaloneProjects: preflightSnapshot.normalizedRegistry.standaloneProjects,
          projectGroups: preflightSnapshot.normalizedRegistry.projectGroups,
          selectedGroupId: preflightSnapshot.normalizedRegistry.selectedGroupId,
          selectedProjectId:
            preflightSnapshot.normalizedRegistry.selectedProjectId,
          recentProjects: nextRecentProjects,
          macroEnabledProjects: nextMacroEnabledProjects,
          projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
            preflightSnapshot.normalizedRegistry.report,
          ),
          isLoading: false,
          lastError: missingMessage,
        });
        void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
        void savePreference(
          PREF_KEYS.MACRO_ENABLED_PROJECTS,
          nextMacroEnabledProjects,
        );
        await persistSessionContext({
          selectedGroupId: preflightSnapshot.normalizedRegistry.selectedGroupId,
          selectedProjectId:
            preflightSnapshot.normalizedRegistry.selectedProjectId,
          mode: get().mode,
        });
        await reconcileProjectRegistryDependencies();
        throw {
          code: "PROJECT_NOT_FOUND",
          message: missingMessage,
          details: {
            requestedProjectId: projectId,
            repairApplied: preflightSnapshot.normalizedRegistry.report.repaired,
          },
        };
      }

      projectRegistryMutationGeneration += 1;
      await services.renameProject({
        projectId: canonicalProject.id,
        name: trimmedName,
      });
      const postMutationSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const normalizedRegistry = postMutationSnapshot.normalizedRegistry;
      const nextRecentProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().recentProjects,
      );
      const nextMacroEnabledProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().macroEnabledProjects,
      );
      collectProjectRegistryIds(
normalizedRegistry
);

      set({
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalizedRegistry.report,
        ),
        isLoading: false,
        lastError: null,
      });
      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );
      await persistSessionContext({
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        mode: get().mode,
      });
      await reconcileProjectRegistryDependencies();
      logProjectRegistryAction("succeeded", {
        action: "rename_project",
        projectId: canonicalProject.id,
        requestedProjectId: projectId,
        canonicalized: canonicalProject.id !== projectId,
        afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
        repairApplied: normalizedRegistry.report.repaired,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      logProjectRegistryAction("failed", {
        action: "rename_project",
        projectId,
        error: normalized.message,
        code: normalized.code,
        details: normalized.details ?? null,
      });
      throw normalized;
    }
  },

  archiveProjectGroup: async (groupId) => {
    set({ isLoading: true, lastError: null });
    try {
      const state = get();
      const group = state.projectGroups.find((candidate) => candidate.id === groupId);
      if (!group) throw new Error("Project group no longer exists in Macro.");
      projectRegistryMutationGeneration += 1;
      await services.archiveProjectGroup({ groupId });
      const currentState = get();
      if (currentState.selectedGroupId === groupId || group.projects.some((project) => project.id === currentState.selectedProjectId)) {
        set({ selectedGroupId: null, selectedProjectId: null, });
      }
      await get().refreshProjectRegistry();
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      throw normalized;
    }
  },

  restoreProjectGroup: async (groupId) => {
    set({ isLoading: true, lastError: null });
    try {
      projectRegistryMutationGeneration += 1;
      await services.restoreProjectGroup({ groupId });
      await get().refreshProjectRegistry();
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      throw normalized;
    }
  },

  archiveProject: async (projectId) => {
    set({ isLoading: true, lastError: null });
    try {
      projectRegistryMutationGeneration += 1;
      await services.archiveProject({ projectId });
      if (get().selectedProjectId === projectId) {
        set({ selectedProjectId: null, });
      }
      await get().refreshProjectRegistry();
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      throw normalized;
    }
  },

  restoreProject: async (projectId) => {
    set({ isLoading: true, lastError: null });
    try {
      projectRegistryMutationGeneration += 1;
      await services.restoreProject({ projectId });
      await get().refreshProjectRegistry();
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      throw normalized;
    }
  },

  removeProjectGroup: async (groupId) => {
    set({ isLoading: true, lastError: null });
    try {
      const previousState = get();
      const removedGroup =
        previousState.projectGroups.find((group) => group.id === groupId) ??
        null;
      logProjectRegistryAction("started", {
        action: "remove_group",
        groupId,
        beforeCount: countProjectsInRegistry(previousState.projectGroups),
      });
      const preflightSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const canonicalGroup = resolveCanonicalProjectGroup(
        preflightSnapshot.normalizedRegistry.projectGroups,
        removedGroup,
      );

      if (!canonicalGroup) {
        const normalizedRegistry = preflightSnapshot.normalizedRegistry;
        const nextRecentProjects = reconcileRememberedProjects(
          normalizedRegistry,
          get().recentProjects,
        );
        const nextMacroEnabledProjects = reconcileRememberedProjects(
          normalizedRegistry,
          get().macroEnabledProjects,
        );
        collectProjectRegistryIds(
normalizedRegistry
);

        set({
          standaloneProjects: normalizedRegistry.standaloneProjects,
          projectGroups: normalizedRegistry.projectGroups,
          selectedGroupId: normalizedRegistry.selectedGroupId,
          selectedProjectId: normalizedRegistry.selectedProjectId,
          recentProjects: nextRecentProjects,
          macroEnabledProjects: nextMacroEnabledProjects,
          projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
            normalizedRegistry.report,
          ),
          isLoading: false,
          lastError: null,
        });

        const nextFocusedProject = findProjectInRegistry(
          normalizedRegistry,
          normalizedRegistry.selectedProjectId,
        );
        void savePreference(
          PREF_KEYS.LAST_SELECTED_GROUP_ID,
          normalizedRegistry.selectedGroupId,
        );
        void savePreference(
          PREF_KEYS.LAST_SELECTED_PROJECT_ID,
          normalizedRegistry.selectedProjectId,
        );
        void savePreference(
          PREF_KEYS.LAST_OPEN_PROJECT_PATH,
          nextFocusedProject?.path &&
            shouldPersistProjectPath(nextFocusedProject.path)
            ? nextFocusedProject.path
            : null,
        );
        void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
        void savePreference(
          PREF_KEYS.MACRO_ENABLED_PROJECTS,
          nextMacroEnabledProjects,
        );
        await persistSessionContext({
          selectedGroupId: normalizedRegistry.selectedGroupId,
          selectedProjectId: normalizedRegistry.selectedProjectId,
          mode: get().mode,
        });
        await reconcileProjectRegistryDependencies();

        if (
          normalizedRegistry.selectedGroupId &&
          get().projectSwitchPolicy === "resume_per_project"
        ) {
          await restoreProjectContext(
            normalizedRegistry.selectedGroupId,
            normalizedRegistry.selectedProjectId,
          );
        }
        logProjectRegistryAction("succeeded", {
          action: "remove_group",
          groupId,
          afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
          alreadyRemoved: true,
          repairApplied: normalizedRegistry.report.repaired,
        });
        return;
      }

      projectRegistryMutationGeneration += 1;
      await services.removeProjectGroup({ groupId: canonicalGroup.id });
      const postMutationSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const normalizedRegistry = postMutationSnapshot.normalizedRegistry;
      const nextRecentProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().recentProjects,
      );
      const nextMacroEnabledProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().macroEnabledProjects,
      );
      collectProjectRegistryIds(
normalizedRegistry
);

      set({
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalizedRegistry.report,
        ),
        isLoading: false,
        lastError: null,
      });

      const nextFocusedProject = findProjectInRegistry(
          normalizedRegistry,
          normalizedRegistry.selectedProjectId,
        );
      void savePreference(
        PREF_KEYS.LAST_SELECTED_GROUP_ID,
        normalizedRegistry.selectedGroupId,
      );
      void savePreference(
        PREF_KEYS.LAST_SELECTED_PROJECT_ID,
        normalizedRegistry.selectedProjectId,
      );
      void savePreference(
        PREF_KEYS.LAST_OPEN_PROJECT_PATH,
        nextFocusedProject?.path &&
          shouldPersistProjectPath(nextFocusedProject.path)
          ? nextFocusedProject.path
          : null,
      );
      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );
      await persistSessionContext({
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        mode: get().mode,
      });
      await reconcileProjectRegistryDependencies();

      if (
        normalizedRegistry.selectedGroupId &&
        get().projectSwitchPolicy === "resume_per_project"
      ) {
        await restoreProjectContext(
          normalizedRegistry.selectedGroupId,
          normalizedRegistry.selectedProjectId,
        );
      }
      logProjectRegistryAction("succeeded", {
        action: "remove_group",
        groupId: canonicalGroup.id,
        requestedGroupId: groupId,
        canonicalized: canonicalGroup.id !== groupId,
        afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
        repairApplied: normalizedRegistry.report.repaired,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      logProjectRegistryAction("failed", {
        action: "remove_group",
        groupId,
        error: normalized.message,
        code: normalized.code,
        details: normalized.details ?? null,
      });
      throw normalized;
    }
  },

  removeProject: async (projectId) => {
    set({ isLoading: true, lastError: null });
    try {
      const previousState = get();
      const removedProject = previousState.getProjectById(projectId) ?? null;
      logProjectRegistryAction("started", {
        action: "remove_project",
        projectId,
        beforeCount: countProjectsInRegistry(previousState.projectGroups),
      });
      const preflightSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const canonicalProject = resolveCanonicalProject(
        preflightSnapshot.normalizedRegistry,
        removedProject,
      );

      if (!canonicalProject) {
        const normalizedRegistry = preflightSnapshot.normalizedRegistry;
        const nextRecentProjects = reconcileRememberedProjects(
          normalizedRegistry,
          get().recentProjects.filter(
            (project) => project.projectId !== projectId,
          ),
        );
        const nextMacroEnabledProjects = reconcileRememberedProjects(
          normalizedRegistry,
          get().macroEnabledProjects.filter(
            (project) => project.projectId !== projectId,
          ),
        );
        collectProjectRegistryIds(
normalizedRegistry
);

        set({
          standaloneProjects: normalizedRegistry.standaloneProjects,
          projectGroups: normalizedRegistry.projectGroups,
          selectedGroupId: normalizedRegistry.selectedGroupId,
          selectedProjectId: normalizedRegistry.selectedProjectId,
          recentProjects: nextRecentProjects,
          macroEnabledProjects: nextMacroEnabledProjects,
          projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
            normalizedRegistry.report,
          ),
          isLoading: false,
          lastError: null,
        });

        const nextFocusedProject = findProjectInRegistry(
          normalizedRegistry,
          normalizedRegistry.selectedProjectId,
        );
        void savePreference(
          PREF_KEYS.LAST_SELECTED_GROUP_ID,
          normalizedRegistry.selectedGroupId,
        );
        void savePreference(
          PREF_KEYS.LAST_SELECTED_PROJECT_ID,
          normalizedRegistry.selectedProjectId,
        );
        void savePreference(
          PREF_KEYS.LAST_OPEN_PROJECT_PATH,
          nextFocusedProject?.path &&
            shouldPersistProjectPath(nextFocusedProject.path)
            ? nextFocusedProject.path
            : null,
        );
        void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
        void savePreference(
          PREF_KEYS.MACRO_ENABLED_PROJECTS,
          nextMacroEnabledProjects,
        );
        await persistSessionContext({
          selectedGroupId: normalizedRegistry.selectedGroupId,
          selectedProjectId: normalizedRegistry.selectedProjectId,
          mode: get().mode,
        });
        await localProjectContext.deleteLocalProjectContextState(projectId);
        await reconcileProjectRegistryDependencies();

        if (
          normalizedRegistry.selectedGroupId &&
          get().projectSwitchPolicy === "resume_per_project"
        ) {
          await restoreProjectContext(
            normalizedRegistry.selectedGroupId,
            normalizedRegistry.selectedProjectId,
          );
        }
        logProjectRegistryAction("succeeded", {
          action: "remove_project",
          projectId,
          afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
          alreadyRemoved: true,
          repairApplied: normalizedRegistry.report.repaired,
        });
        return;
      }

      projectRegistryMutationGeneration += 1;
      await services.removeProject({ projectId: canonicalProject.id });
      const postMutationSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId:
          get().selectedProjectId === canonicalProject.id
            ? null
            : get().selectedProjectId,
      });
      const normalizedRegistry = postMutationSnapshot.normalizedRegistry;
      const nextRecentProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().recentProjects.filter(
          (project) => project.projectId !== canonicalProject.id,
        ),
      );
      const nextMacroEnabledProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().macroEnabledProjects.filter(
          (project) => project.projectId !== canonicalProject.id,
        ),
      );
      collectProjectRegistryIds(
normalizedRegistry
);

      set({
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalizedRegistry.report,
        ),
        isLoading: false,
        lastError: null,
      });

      const nextFocusedProject = findProjectInRegistry(
          normalizedRegistry,
          normalizedRegistry.selectedProjectId,
        );
      void savePreference(
        PREF_KEYS.LAST_SELECTED_GROUP_ID,
        normalizedRegistry.selectedGroupId,
      );
      void savePreference(
        PREF_KEYS.LAST_SELECTED_PROJECT_ID,
        normalizedRegistry.selectedProjectId,
      );
      void savePreference(
        PREF_KEYS.LAST_OPEN_PROJECT_PATH,
        nextFocusedProject?.path &&
          shouldPersistProjectPath(nextFocusedProject.path)
          ? nextFocusedProject.path
          : null,
      );
      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );
      await persistSessionContext({
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        mode: get().mode,
      });
      await localProjectContext.deleteLocalProjectContextState(canonicalProject.id);
      await reconcileProjectRegistryDependencies();

      if (
        normalizedRegistry.selectedGroupId &&
        get().projectSwitchPolicy === "resume_per_project"
      ) {
        await restoreProjectContext(
          normalizedRegistry.selectedGroupId,
          normalizedRegistry.selectedProjectId,
        );
      }
      logProjectRegistryAction("succeeded", {
        action: "remove_project",
        projectId: canonicalProject.id,
        requestedProjectId: projectId,
        canonicalized: canonicalProject.id !== projectId,
        afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
        repairApplied: normalizedRegistry.report.repaired,
      });
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      logProjectRegistryAction("failed", {
        action: "remove_project",
        projectId,
        error: normalized.message,
        code: normalized.code,
        details: normalized.details ?? null,
      });
      throw normalized;
    }
  },

  debugResetProject: async (projectId) => {
    set({ isLoading: true, lastError: null });
    try {
      const previousState = get();
      const resetProject = previousState.getProjectById(projectId) ?? null;
      logProjectRegistryAction("started", {
        action: "debug_reset_project",
        projectId,
        beforeCount: countProjectsInRegistry(previousState.projectGroups),
      });
      const preflightSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const canonicalProject = resolveCanonicalProject(
        preflightSnapshot.normalizedRegistry,
        resetProject,
      );

      if (!canonicalProject) {
        throw {
          code: "PROJECT_NOT_FOUND",
          message: "Project no longer exists in Macro.",
        };
      }

      const canonicalProjectGroupId =
        getProjectGroupByProjectId(
          preflightSnapshot.normalizedRegistry.projectGroups,
          canonicalProject.id,
        )?.id ?? null;
      const registryAfterReset = preflightSnapshot.normalizedRegistry.projectGroups
        .map((group) => ({
          ...group,
          projects: group.projects.filter(
            (project) => project.id !== canonicalProject.id,
          ),
        }))
        .filter((group) => group.projects.length > 0);
      const allProjectsAfterReset = registryAfterReset.flatMap(
        (group) => group.projects,
      );
      const previousSelectedProjectStillValid = Boolean(
        previousState.selectedProjectId &&
          allProjectsAfterReset.some(
            (project) => project.id === previousState.selectedProjectId,
          ),
      );
      const previousSelectedGroupStillValid = Boolean(
        previousState.selectedGroupId &&
          registryAfterReset.some(
            (group) => group.id === previousState.selectedGroupId,
          ),
      );
      const sameGroupFallbackProject = canonicalProjectGroupId
        ? (registryAfterReset
            .find((group) => group.id === canonicalProjectGroupId)
            ?.projects[0] ?? null)
        : null;
      const firstFallbackGroup = registryAfterReset[0] ?? null;
      const firstFallbackProject = firstFallbackGroup?.projects[0] ?? null;
      const nextSelection =
        previousSelectedProjectStillValid && previousState.selectedProjectId
          ? {
              selectedGroupId:
                getProjectGroupByProjectId(
                  registryAfterReset,
                  previousState.selectedProjectId,
                )?.id ?? previousState.selectedGroupId,
              selectedProjectId: previousState.selectedProjectId,
            }
          : previousSelectedGroupStillValid &&
              previousState.selectedProjectId !== canonicalProject.id
            ? {
                selectedGroupId: previousState.selectedGroupId,
                selectedProjectId: null,
              }
            : sameGroupFallbackProject
              ? {
                  selectedGroupId: canonicalProjectGroupId,
                  selectedProjectId: sameGroupFallbackProject.id,
                }
              : firstFallbackProject
                ? {
                    selectedGroupId: firstFallbackGroup?.id ?? null,
                    selectedProjectId: firstFallbackProject.id,
                  }
                : {
                    selectedGroupId: null,
                    selectedProjectId: null,
                  };

      projectRegistryMutationGeneration += 1;
      const resetReport = await services.debugResetProject({
        projectId: canonicalProject.id,
        force: true,
      });
      const postMutationSnapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: nextSelection.selectedGroupId,
        selectedProjectId: nextSelection.selectedProjectId,
      });
      const normalizedRegistry = postMutationSnapshot.normalizedRegistry;
      const nextRecentProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().recentProjects.filter(
          (project) => project.projectId !== canonicalProject.id,
        ),
      );
      const nextMacroEnabledProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().macroEnabledProjects.filter(
          (project) => project.projectId !== canonicalProject.id,
        ),
      );
      collectProjectRegistryIds(
normalizedRegistry
);

      set({
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummaryForUser(
          normalizedRegistry.report,
          { suppressSelectionOnly: true },
        ),
        isLoading: false,
        lastError: null,
      });

      const nextFocusedProject = findProjectInRegistry(
          normalizedRegistry,
          normalizedRegistry.selectedProjectId,
        );
      void savePreference(
        PREF_KEYS.LAST_SELECTED_GROUP_ID,
        normalizedRegistry.selectedGroupId,
      );
      void savePreference(
        PREF_KEYS.LAST_SELECTED_PROJECT_ID,
        normalizedRegistry.selectedProjectId,
      );
      void savePreference(
        PREF_KEYS.LAST_OPEN_PROJECT_PATH,
        nextFocusedProject?.path &&
          shouldPersistProjectPath(nextFocusedProject.path)
          ? nextFocusedProject.path
          : null,
      );
      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );
      await localProjectContext.deleteLocalProjectContextState(canonicalProject.id);
      await persistSessionContext({
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        mode: get().mode,
      });
      await reconcileProjectRegistryDependencies();

      logProjectRegistryAction("succeeded", {
        action: "debug_reset_project",
        projectId: canonicalProject.id,
        requestedProjectId: projectId,
        canonicalized: canonicalProject.id !== projectId,
        afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
        removedTaskWorktrees: resetReport.removedTaskWorktrees,
        removedMetadataWorktree: resetReport.removedMetadataWorktree,
        removedMacroBranch: resetReport.removedMacroBranch,
        warningCount: resetReport.warnings.length,
        repairApplied: normalizedRegistry.report.repaired,
      });
      return resetReport;
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      logProjectRegistryAction("failed", {
        action: "debug_reset_project",
        projectId,
        error: normalized.message,
        code: normalized.code,
        details: normalized.details ?? null,
      });
      throw normalized;
    }
  },

  // Settings modal
  openSettings: (tab = "general") =>
    set({ settingsOpen: true, activeSettingsTab: tab }),
  closeSettings: () => set({ settingsOpen: false }),
  setSettingsTab: (tab) => set({ activeSettingsTab: tab }),

  openProjectNavigator: () => set({ projectNavigatorOpen: true }),
  closeProjectNavigator: () => set({ projectNavigatorOpen: false }),

  openProjectModal: (groupId = null) =>
    set({ projectModalOpen: true, projectModalGroupId: groupId }),

  closeProjectModal: () =>
    set({ projectModalOpen: false, projectModalGroupId: null }),

  cancelProjectAddOperation: async (requestId) => {
    const operation = get().projectAddOperation;
    if (!operation || operation.requestId !== requestId) {
      return;
    }
    set({
      projectAddOperation: {
        ...operation,
        status: "cancelling",
      },
    });
    try {
      await services.cancelProjectOperation(requestId);
    } finally {
      const current = get().projectAddOperation;
      if (current?.requestId === requestId) {
        set({ projectAddOperation: null, isLoading: false });
      }
    }
  },

  createProject: async (data: CreateProjectData) => {
    const requestId = data.requestId || createProjectAddRequestId();
    const deadline = createProjectCreationDeadline(requestId);
    set({
      isLoading: true,
      lastError: null,
      projectAddOperation: {
        requestId,
        status: "running",
        path: data.path ?? null,
        startedAt: Date.now(),
        canCancel: true,
      },
    });
    try {
      const previousState = get();
      const gitFlowSettings =
        data.gitFlowSettings || getDefaultProjectGitFlowSettings();
      logProjectRegistryAction("started", {
        action: "create_project",
        requestId,
        groupId: data.groupId,
        path: data.path ?? null,
        beforeCount: countProjectsInRegistry(previousState.projectGroups),
      });
      projectRegistryMutationGeneration += 1;
      const { project: newProject } = await deadline.wait(services.createProject({
        ...data,
        gitFlowSettings,
        requestId,
      }));
      logProjectRegistryAction("succeeded", {
        action: "create_project_backend",
        requestId,
        projectId: newProject.id,
      });
      if (get().projectAddOperation?.requestId !== requestId) {
        return newProject;
      }
      const state = get();
      if (state.selectedGroupId) {
        await deadline.wait(persistCurrentProjectContext(
          state.selectedGroupId,
          state.selectedProjectId,
        ));
        if (get().projectAddOperation?.requestId !== requestId) {
          return newProject;
        }
      }
	      const {
	        standaloneProjects: syncedStandaloneProjects,
	        projectGroups: syncedGroups,
	      } = await deadline.wait(services.getAppBootstrap());
	      if (get().projectAddOperation?.requestId !== requestId) {
	        return newProject;
	      }
	      const syncedRegistry = {
	        standaloneProjects: syncedStandaloneProjects ?? [],
	        projectGroups: syncedGroups,
	      };
	      const syncedGroupForProject = getProjectGroupIdFromRegistry(syncedRegistry, newProject.id);
	      const syncedProject = findProjectInRegistry(syncedRegistry, newProject.id);
	      const fallbackRegistry = data.groupId
	        ? {
	            standaloneProjects: state.standaloneProjects,
	            projectGroups: insertProjectInGroups(state.projectGroups, newProject, data.groupId)
	              .projectGroups,
	          }
	        : {
	            standaloneProjects: [...state.standaloneProjects, newProject],
	            projectGroups: state.projectGroups,
	          };
	      const seededRegistry = syncedProject ? syncedRegistry : fallbackRegistry;
	      const normalizedRegistry = normalizeProjectRegistry({
	        standaloneProjects: seededRegistry.standaloneProjects,
	        projectGroups: seededRegistry.projectGroups,
	        selectedGroupId: syncedGroupForProject ?? data.groupId ?? null,
	        selectedProjectId: newProject.id,
	      });
	      const targetGroupId = getProjectGroupIdFromRegistry(normalizedRegistry, newProject.id);
	      const isCurrentGroup = targetGroupId === state.selectedGroupId;
      const preferredFocusProjectId = targetGroupId
        ? (getFocusedProjectIdForGroup(
            normalizedRegistry.projectGroups,
            targetGroupId,
            isCurrentGroup ? state.selectedProjectId : newProject.id,
          ) ?? newProject.id)
        : (normalizedRegistry.selectedProjectId ?? newProject.id);

	      const rememberedProject: RememberedProject = {
	        projectId: newProject.id,
	        groupId: targetGroupId,
	        name: newProject.name,
	        path: newProject.path,
	        lastOpenedAt: new Date().toISOString(),
	      };

      const nextRecentProjects = reconcileRememberedProjects(
	        normalizedRegistry,
	        upsertRememberedProject(state.recentProjects, rememberedProject),
	      );
      const nextMacroEnabledProjects = reconcileRememberedProjects(
	        normalizedRegistry,
	        upsertRememberedProject(
	          state.macroEnabledProjects,
	          rememberedProject,
	        ),
	      );
      collectProjectRegistryIds(
normalizedRegistry
);

      set({
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
	        selectedGroupId: targetGroupId,
        selectedProjectId: preferredFocusProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalizedRegistry.report,
        ),
      });
      void savePreference(
	        PREF_KEYS.LAST_SELECTED_GROUP_ID,
	        targetGroupId,
      );
      void savePreference(
        PREF_KEYS.LAST_SELECTED_PROJECT_ID,
        preferredFocusProjectId,
      );
      if (shouldPersistProjectPath(newProject.path)) {
        void savePreference(PREF_KEYS.LAST_OPEN_PROJECT_PATH, newProject.path);
      } else {
        void savePreference(PREF_KEYS.LAST_OPEN_PROJECT_PATH, null);
      }
      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );

      schedulePostCreateSessionPersistence({
        requestId,
        selectedGroupId: targetGroupId,
        selectedProjectId: preferredFocusProjectId,
        mode: state.mode,
      });

      logProjectRegistryAction("succeeded", {
        action: "create_project",
        requestId,
        projectId: newProject.id,
        groupId: targetGroupId ?? normalizedRegistry.selectedGroupId,
        afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
        repairApplied: normalizedRegistry.report.repaired,
      });
      set({ isLoading: false, lastError: null, projectAddOperation: null });
      schedulePostCreateHydration({
        requestId,
        action: "create_project",
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
        groupId: targetGroupId,
        projectId: preferredFocusProjectId,
      });
      return newProject;
    } catch (error) {
      const normalized = toServiceError(error);
      const current = get().projectAddOperation;
      if (current?.requestId === requestId) {
        set({
          isLoading: false,
          lastError: current.status === "cancelling" ? null : normalized.message,
          projectAddOperation: null,
        });
      }
      logProjectRegistryAction("failed", {
        action: "create_project",
        requestId,
        groupId: data.groupId,
        path: data.path ?? null,
        error: normalized.message,
      });
      throw normalized;
    } finally {
      deadline.dispose();
    }
  },

  createNewProjectRepo: async (data) => {
    const requestId = data.requestId || createProjectAddRequestId();
    const deadline = createProjectCreationDeadline(requestId);
    set({
      isLoading: true,
      lastError: null,
      projectAddOperation: {
        requestId,
        status: "running",
        path: data.parentPath,
        startedAt: Date.now(),
        canCancel: true,
      },
    });
    try {
      const previousState = get();
      const gitFlowSettings =
        data.gitFlowSettings || getDefaultProjectGitFlowSettings();
      logProjectRegistryAction("started", {
        action: "create_new_project_repo",
        requestId,
        groupId: data.groupId,
        parentPath: data.parentPath,
        folderName: data.folderName,
        beforeCount: countProjectsInRegistry(previousState.projectGroups),
      });
      projectRegistryMutationGeneration += 1;
      const result = await deadline.wait(services.createNewProjectRepo({
        ...data,
        gitFlowSettings,
        requestId,
      }));
      const newProject = result.project;
      logProjectRegistryAction("succeeded", {
        action: "create_new_project_repo_backend",
        requestId,
        projectId: newProject.id,
      });
      if (get().projectAddOperation?.requestId !== requestId) {
        return result;
      }
      const state = get();
      if (state.selectedGroupId) {
        await deadline.wait(persistCurrentProjectContext(
          state.selectedGroupId,
          state.selectedProjectId,
        ));
        if (get().projectAddOperation?.requestId !== requestId) {
          return result;
        }
      }
	      const {
	        standaloneProjects: syncedStandaloneProjects,
	        projectGroups: syncedGroups,
	      } = await deadline.wait(services.getAppBootstrap());
	      if (get().projectAddOperation?.requestId !== requestId) {
	        return result;
	      }
	      const syncedRegistry = {
	        standaloneProjects: syncedStandaloneProjects ?? [],
	        projectGroups: syncedGroups,
	      };
	      const syncedGroupForProject = getProjectGroupIdFromRegistry(syncedRegistry, newProject.id);
	      const syncedProject = findProjectInRegistry(syncedRegistry, newProject.id);
	      const fallbackRegistry = data.groupId
	        ? {
	            standaloneProjects: state.standaloneProjects,
	            projectGroups: insertProjectInGroups(state.projectGroups, newProject, data.groupId)
	              .projectGroups,
	          }
	        : {
	            standaloneProjects: [...state.standaloneProjects, newProject],
	            projectGroups: state.projectGroups,
	          };
	      const seededRegistry = syncedProject ? syncedRegistry : fallbackRegistry;
	      const normalizedRegistry = normalizeProjectRegistry({
	        standaloneProjects: seededRegistry.standaloneProjects,
	        projectGroups: seededRegistry.projectGroups,
	        selectedGroupId: syncedGroupForProject ?? data.groupId ?? null,
	        selectedProjectId: newProject.id,
	      });
	      const targetGroupId = getProjectGroupIdFromRegistry(normalizedRegistry, newProject.id);
      const isCurrentGroup = targetGroupId === state.selectedGroupId;
      const preferredFocusProjectId = targetGroupId
        ? (getFocusedProjectIdForGroup(
            normalizedRegistry.projectGroups,
            targetGroupId,
            isCurrentGroup ? state.selectedProjectId : newProject.id,
          ) ?? newProject.id)
        : (normalizedRegistry.selectedProjectId ?? newProject.id);

	      const rememberedProject: RememberedProject = {
	        projectId: newProject.id,
	        groupId: targetGroupId,
	        name: newProject.name,
	        path: newProject.path,
	        lastOpenedAt: new Date().toISOString(),
	      };

      const nextRecentProjects = reconcileRememberedProjects(
	        normalizedRegistry,
	        upsertRememberedProject(state.recentProjects, rememberedProject),
      );
      const nextMacroEnabledProjects = reconcileRememberedProjects(
	        normalizedRegistry,
	        upsertRememberedProject(
	          state.macroEnabledProjects,
	          rememberedProject,
	        ),
      );
      collectProjectRegistryIds(
normalizedRegistry
);

      set({
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
	        selectedGroupId: targetGroupId,
        selectedProjectId: preferredFocusProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalizedRegistry.report,
        ),
      });
      void savePreference(
	        PREF_KEYS.LAST_SELECTED_GROUP_ID,
	        targetGroupId,
      );
      void savePreference(
        PREF_KEYS.LAST_SELECTED_PROJECT_ID,
        preferredFocusProjectId,
      );
      if (shouldPersistProjectPath(newProject.path)) {
        void savePreference(PREF_KEYS.LAST_OPEN_PROJECT_PATH, newProject.path);
      } else {
        void savePreference(PREF_KEYS.LAST_OPEN_PROJECT_PATH, null);
      }
      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );

      schedulePostCreateSessionPersistence({
        requestId,
	        selectedGroupId: targetGroupId,
        selectedProjectId: preferredFocusProjectId,
        mode: state.mode,
      });

      logProjectRegistryAction("succeeded", {
        action: "create_new_project_repo",
        requestId,
        projectId: newProject.id,
        groupId: targetGroupId ?? normalizedRegistry.selectedGroupId,
        afterCount: countProjectsInRegistry(normalizedRegistry.projectGroups),
        repairApplied: normalizedRegistry.report.repaired,
      });
      set({ isLoading: false, lastError: null, projectAddOperation: null });
      schedulePostCreateHydration({
        requestId,
        action: "create_new_project_repo",
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
        groupId: targetGroupId,
        projectId: preferredFocusProjectId,
      });
      return result;
    } catch (error) {
      const normalized = toServiceError(error);
      const current = get().projectAddOperation;
      if (current?.requestId === requestId) {
        set({
          isLoading: false,
          lastError: current.status === "cancelling" ? null : normalized.message,
          projectAddOperation: null,
        });
      }
      logProjectRegistryAction("failed", {
        action: "create_new_project_repo",
        requestId,
        groupId: data.groupId,
        parentPath: data.parentPath,
        folderName: data.folderName,
        error: normalized.message,
        code: normalized.code,
        details: normalized.details ?? null,
      });
      throw normalized;
    } finally {
      deadline.dispose();
    }
  },

  refreshProjectRegistry: async () => {
    set({ isLoading: true, lastError: null });
    try {
      const previousState = get();
      const mutationGeneration = projectRegistryMutationGeneration;
      const snapshot = await loadProjectRegistrySnapshot({
        selectedGroupId: get().selectedGroupId,
        selectedProjectId: get().selectedProjectId,
      });
      const currentState = get();
      if (mutationGeneration !== projectRegistryMutationGeneration ||
        currentState.projectGroups !== previousState.projectGroups ||
        currentState.standaloneProjects !== previousState.standaloneProjects) {
        set({ isLoading: false });
        return;
      }
      const normalizedRegistry = normalizeProjectRegistry({
        ...snapshot.normalizedRegistry,
        selectedGroupId: currentState.selectedGroupId,
        selectedProjectId: currentState.selectedProjectId,
      });
      if (currentState.selectedGroupId === null && currentState.selectedProjectId === null) {
        normalizedRegistry.selectedGroupId = null;
        normalizedRegistry.selectedProjectId = null;
      }
      const nextRecentProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().recentProjects,
      );
      const nextMacroEnabledProjects = reconcileRememberedProjects(
        normalizedRegistry,
        get().macroEnabledProjects,
      );
      collectProjectRegistryIds(
normalizedRegistry
);

      set({
        standaloneProjects: normalizedRegistry.standaloneProjects,
        projectGroups: normalizedRegistry.projectGroups,
        selectedGroupId: normalizedRegistry.selectedGroupId,
        selectedProjectId: normalizedRegistry.selectedProjectId,
        recentProjects: nextRecentProjects,
        macroEnabledProjects: nextMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalizedRegistry.report,
        ),
        isLoading: false,
        lastError: null,
      });
      void savePreference(PREF_KEYS.RECENT_PROJECTS, nextRecentProjects);
      void savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        nextMacroEnabledProjects,
      );
      // A navigation can also happen while persisting or reconciling the session.
      // Repair an obsolete write with the current selection before finishing.
      while (true) {
        const selection = get();
        const selectionChanged = () => {
          const latest = get();
          return latest.selectedGroupId !== selection.selectedGroupId ||
            latest.selectedProjectId !== selection.selectedProjectId ||
            latest.mode !== selection.mode;
        };
        await persistSessionContext({
          selectedGroupId: selection.selectedGroupId,
          selectedProjectId: selection.selectedProjectId,
          mode: selection.mode,
        });
        if (selectionChanged()) continue;
        await reconcileProjectRegistryDependencies();
        if (!selectionChanged()) break;
      }
    } catch (error) {
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      throw normalized;
    }
  },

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

	  getProjectById: (id) => {
	    const state = get();
	    const standaloneProject = state.standaloneProjects.find((project) => project.id === id);
	    if (standaloneProject) return standaloneProject;
	    for (const group of state.projectGroups) {
      const project = group.projects.find((p) => p.id === id);
      if (project) return project;
    }
    return undefined;
  },

  initializeCritical: async (lifecycle) => {
    lifecycle?.assertActive();
    set({ isLoading: true, lastError: null });
    try {
      logProjectRegistryAction("started", { action: "initializeCritical" });
      await purgeLegacyImplementExecutionModePreference();
      lifecycle?.assertActive();
      // Load persisted panel preferences
      const [
        activeThemeId,
        leftWidth,
        architectLeftWidth,
        rightWidth,
        leftOpen,
        rightOpen,
        uiZoomMode,
        uiZoomLevel,
        codeOverflowMode,
        lastSelectedGroupId,
        lastSelectedProjectId,
        lastOpenProjectPath,
        lastActiveMode,
        recentProjects,
        macroEnabledProjects,
        inAppNotificationsEnabled,
        notificationChannelModes,
        storedProjectSwitchPolicy,
        sessionContext,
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
        loadPreference<string | null>(PREF_KEYS.LAST_SELECTED_GROUP_ID),
        loadPreference<string | null>(PREF_KEYS.LAST_SELECTED_PROJECT_ID),
        loadPreference<string | null>(PREF_KEYS.LAST_OPEN_PROJECT_PATH),
        loadPreference<AppMode>(PREF_KEYS.LAST_ACTIVE_MODE),
        loadPreference<RememberedProject[]>(PREF_KEYS.RECENT_PROJECTS),
        loadPreference<RememberedProject[]>(PREF_KEYS.MACRO_ENABLED_PROJECTS),
        loadPreference<boolean>(PREF_KEYS.IN_APP_NOTIFICATIONS_ENABLED),
        loadPreference<NotificationChannelModes>(
          PREF_KEYS.NOTIFICATION_CHANNEL_MODES,
        ),
        localProjectContext.getProjectSwitchPolicy(),
        localProjectContext.getLocalSessionContextState(),
      ]);
      lifecycle?.assertActive();

      const normalizedZoomMode: UiZoomMode =
        uiZoomMode === "override" ? "override" : "auto";
      const normalizedZoomLevel = clampUiZoomLevel(uiZoomLevel);
      const normalizedCodeOverflowMode =
        normalizeCodeOverflowMode(codeOverflowMode);

      const prunedRecentProjects =
        pruneLegacyRememberedProjects(recentProjects);
      const prunedMacroEnabledProjects =
        pruneLegacyRememberedProjects(macroEnabledProjects);
      let metadataRecoveryReport: WorkspaceMetadataRecoveryReportDto | null =
        null;
      let bootstrapStandaloneProjects: Project[] = [];
      let bootstrapProjectGroups: ProjectGroup[] = [];
      let bootstrapErrorMessage: string | null = null;

      try {
        const bootstrap = await services.getAppBootstrap();
        lifecycle?.assertActive();
        bootstrapStandaloneProjects = bootstrap.standaloneProjects ?? [];
        bootstrapProjectGroups = bootstrap.projectGroups;
      } catch (bootstrapError) {
        lifecycle?.assertActive();
        bootstrapErrorMessage = toServiceError(bootstrapError).message;
        devLogger.info(
          `[Init] workspace bootstrap failed: ${bootstrapErrorMessage}`,
        );
      }

      const prunedStandaloneProjects = pruneLegacyPlaceholderStandaloneProjects(
        bootstrapStandaloneProjects,
      );
      const prunedProjectGroups = pruneLegacyPlaceholderWorkspaces(
        bootstrapProjectGroups,
      );

      const sessionSelectedProjectId =
        sessionContext?.selectedProjectId ?? null;
      const sessionSelectedGroupId = sessionContext?.selectedGroupId ?? null;
      const sessionMode = isAppMode(sessionContext?.mode)
        ? sessionContext.mode
        : null;
      const effectiveLastSelectedProjectId =
        sessionSelectedProjectId || lastSelectedProjectId;
      const effectiveLastSelectedGroupId =
        sessionSelectedGroupId || lastSelectedGroupId;

      const normalizedRegistry = normalizeProjectRegistry({
        standaloneProjects: prunedStandaloneProjects,
        projectGroups: prunedProjectGroups,
        selectedGroupId: effectiveLastSelectedGroupId,
        selectedProjectId: effectiveLastSelectedProjectId,
      });
      let resolvedStandaloneProjects = normalizedRegistry.standaloneProjects;
      let resolvedProjectGroups = normalizedRegistry.projectGroups;
      let resolvedGroupId = normalizedRegistry.selectedGroupId;
      let resolvedProjectId = normalizedRegistry.selectedProjectId;

      const cleanedRecentProjects = reconcileRememberedProjects(
        {
          standaloneProjects: resolvedStandaloneProjects,
          projectGroups: resolvedProjectGroups,
        },
        prunedRecentProjects,
        { preserveUnmatched: true },
      );
      const cleanedMacroEnabledProjects = reconcileRememberedProjects(
        {
          standaloneProjects: resolvedStandaloneProjects,
          projectGroups: resolvedProjectGroups,
        },
        prunedMacroEnabledProjects,
        { preserveUnmatched: true },
      );

      const sanitizedLastOpenProjectPath = shouldPersistProjectPath(
        lastOpenProjectPath,
      )
        ? lastOpenProjectPath
        : null;

      if (!sanitizedLastOpenProjectPath && lastOpenProjectPath) {
        await savePreference(PREF_KEYS.LAST_OPEN_PROJECT_PATH, null);
        lifecycle?.assertActive();
      }

      if (!resolvedProjectId && sanitizedLastOpenProjectPath) {
        const normalizedLastPath = normalizePath(sanitizedLastOpenProjectPath);
        const standaloneProjectForPath = resolvedStandaloneProjects.find(
          (project) => normalizePath(project.path) === normalizedLastPath,
        );
        if (standaloneProjectForPath) {
          resolvedGroupId = null;
          resolvedProjectId = standaloneProjectForPath.id;
        }
        const groupForPath = resolvedProjectGroups.find((group) =>
          group.projects.some(
            (project) => normalizePath(project.path) === normalizedLastPath,
          ),
        );

        if (!standaloneProjectForPath && groupForPath) {
          resolvedGroupId = groupForPath.id;
        } else if (!standaloneProjectForPath) {
          await savePreference(PREF_KEYS.LAST_OPEN_PROJECT_PATH, null);
          lifecycle?.assertActive();
        }
      }

      if (!resolvedGroupId && !resolvedProjectId) {
        const firstValidRecent = cleanedRecentProjects.find((recent) =>
          getAllProjectsFromRegistry({
            standaloneProjects: resolvedStandaloneProjects,
            projectGroups: resolvedProjectGroups,
          }).some(
            (project) => normalizePath(project.path) === normalizePath(recent.path),
          ),
        );

        if (firstValidRecent) {
          const recentProjectMatch = getAllProjectsFromRegistry({
            standaloneProjects: resolvedStandaloneProjects,
            projectGroups: resolvedProjectGroups,
          }).find(
            (project) =>
              normalizePath(project.path) === normalizePath(firstValidRecent.path),
          );
          resolvedGroupId = getProjectGroupIdFromRegistry(
            {
              standaloneProjects: resolvedStandaloneProjects,
              projectGroups: resolvedProjectGroups,
            },
            recentProjectMatch?.id ?? null,
          );
          resolvedProjectId = recentProjectMatch?.id ?? null;
        }
      }

      if (!resolvedGroupId && !resolvedProjectId) {
        const firstStandaloneProject = resolvedStandaloneProjects[0] ?? null;
        if (firstStandaloneProject) {
          resolvedProjectId = firstStandaloneProject.id;
        } else {
          resolvedGroupId = resolvedProjectGroups[0]?.id ?? null;
        }
      }

      if (resolvedGroupId) {
        resolvedProjectId = resolveExplicitProjectIdForGroup(
          resolvedProjectGroups,
          resolvedGroupId,
          resolvedProjectId,
        );
      }

      const resolvedMode: AppMode = isAppMode(sessionMode)
        ? sessionMode
        : isAppMode(lastActiveMode)
          ? lastActiveMode
          : "Implement";
	      collectProjectRegistryIds(
{
standaloneProjects: resolvedStandaloneProjects,
projectGroups: resolvedProjectGroups,
}
);

      set({
        activeThemeId,
        mode: resolvedMode,
	        standaloneProjects: resolvedStandaloneProjects,
	        projectGroups: resolvedProjectGroups,
        selectedGroupId: resolvedGroupId,
        selectedProjectId: resolvedProjectId,
        recentProjects: cleanedRecentProjects,
        macroEnabledProjects: cleanedMacroEnabledProjects,
        projectRegistryRepairSummary: formatProjectRegistryRepairSummary(
          normalizedRegistry.report,
        ),
        metadataRecoveryReport,
        leftPanelWidth: leftWidth,
        architectLeftPanelWidth: architectLeftWidth,
        rightPanelWidth: rightWidth,
        isLeftPanelOpen: leftOpen,
        isRightPanelOpen: rightOpen,
        uiZoomMode: normalizedZoomMode,
        uiZoomLevel: normalizedZoomLevel,
        codeOverflowMode: normalizedCodeOverflowMode,
        inAppNotificationsEnabled: inAppNotificationsEnabled !== false,
        notificationChannelModes: sanitizeNotificationChannelModes(
          notificationChannelModes,
        ),
        projectSwitchPolicy: storedProjectSwitchPolicy,
        isProjectSwitching: false,
        isLoading: false,
        lastError: bootstrapErrorMessage
          ? `Workspace metadata could not be loaded. Macro opened an empty shell: ${bootstrapErrorMessage}`
          : null,
      });

      await savePreference(PREF_KEYS.RECENT_PROJECTS, cleanedRecentProjects);
      lifecycle?.assertActive();
      await savePreference(
        PREF_KEYS.MACRO_ENABLED_PROJECTS,
        cleanedMacroEnabledProjects,
      );
      lifecycle?.assertActive();
	      const resolvedFocusedProject = resolvedProjectId
	        ? findProjectInRegistry(
	            {
	              standaloneProjects: resolvedStandaloneProjects,
	              projectGroups: resolvedProjectGroups,
	            },
	            resolvedProjectId,
	          )
	        : null;
      await savePreference(
        PREF_KEYS.LAST_OPEN_PROJECT_PATH,
        resolvedFocusedProject?.path &&
          shouldPersistProjectPath(resolvedFocusedProject.path)
          ? resolvedFocusedProject.path
          : null,
      );
      lifecycle?.assertActive();
      logProjectRegistryAction("succeeded", {
        action: "initializeCritical",
        afterCount: countProjectsInProjectRegistry({
          standaloneProjects: resolvedStandaloneProjects,
          projectGroups: resolvedProjectGroups,
        }),
        repairApplied: normalizedRegistry.report.repaired,
      });
    } catch (error) {
      lifecycle?.assertActive();
      const normalized = toServiceError(error);
      set({ isLoading: false, lastError: normalized.message });
      logProjectRegistryAction("failed", {
        action: "initializeCritical",
        error: normalized.message,
      });
    }
  },

  resumeAfterInitialize: async (lifecycle) => {
    lifecycle?.assertActive();
    const state = get();
    try {
      await persistSessionContext({
        selectedGroupId: state.selectedGroupId,
        selectedProjectId: state.selectedProjectId,
        mode: state.mode,
      }, lifecycle);
      lifecycle?.assertActive();
    } catch (error) {
      lifecycle?.assertActive();
      devLogger.info(
        `[Init] session context persistence failed after shell boot: ${toServiceError(error).message}`,
      );
    }

    if (get().mode === "Architect") {
      await useArchitectLibraryStore.getState().restoreSelection();
      return;
    }
    try {
	      await reconcileProjectRegistryDependencies(lifecycle);
	      lifecycle?.assertActive();
    } catch (error) {
      lifecycle?.assertActive();
      devLogger.info(
        `[Init] project registry dependency reconciliation failed after shell boot: ${toServiceError(error).message}`,
      );
    }

    try {
	      const current = get();
	      if (
	        current.selectedGroupId &&
	        current.projectSwitchPolicy === "resume_per_project"
	      ) {
	        await restoreProjectContext(current.selectedGroupId, undefined, lifecycle);
	        lifecycle?.assertActive();
	      }
    } catch (error) {
      lifecycle?.assertActive();
      devLogger.info(
        `[Init] project context restore failed after shell boot: ${toServiceError(error).message}`,
      );
    }

    return;
  },

  initialize: async (lifecycle) => {
    lifecycle?.assertActive();
    await get().initializeCritical(lifecycle);
    lifecycle?.assertActive();
    await get().resumeAfterInitialize(lifecycle);
    lifecycle?.assertActive();
  },
}));
