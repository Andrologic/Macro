export const INDEFINITE_TASK_SNOOZE = -1;
export const ALL_PROJECTS_FILTER = '__all_projects__';
export const TASK_QUEUE_STATUS_FILTERS = ['all', 'in_progress', 'completed', 'snoozed'] as const;

export type TaskQueueStatusFilter = (typeof TASK_QUEUE_STATUS_FILTERS)[number];

export interface ImplementViewFilters {
  version: 1;
  projectId: string;
  status: TaskQueueStatusFilter;
  showArchived: boolean;
  showBlockedTasks: boolean;
  showWithoutInteraction: boolean;
  snoozedUntilByTaskId?: Record<string, number>;
  snoozeShortcutMinutes?: number;
}

export interface ArchivedViewFilter {
  version: 1;
  showArchived: boolean;
}

export const DEFAULT_IMPLEMENT_VIEW_FILTERS: ImplementViewFilters = {
  version: 1,
  projectId: ALL_PROJECTS_FILTER,
  status: 'all',
  showArchived: false,
  showBlockedTasks: false,
  showWithoutInteraction: false,
};

export const DEFAULT_ARCHITECT_VIEW_FILTERS: ArchivedViewFilter = {
  version: 1,
  showArchived: false,
};

export const DEFAULT_CHAT_VIEW_FILTERS: ArchivedViewFilter = {
  version: 1,
  showArchived: false,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTaskQueueStatusFilter = (value: unknown): value is TaskQueueStatusFilter =>
  typeof value === 'string' &&
  (TASK_QUEUE_STATUS_FILTERS as readonly string[]).includes(value);

export const normalizeImplementViewFilters = (value: unknown): ImplementViewFilters => {
  if (!isRecord(value) || value.version !== 1) {
    return { ...DEFAULT_IMPLEMENT_VIEW_FILTERS };
  }

  const snoozes = isRecord(value.snoozedUntilByTaskId)
    ? Object.entries(value.snoozedUntilByTaskId).filter((entry): entry is [string, number] =>
      typeof entry[1] === 'number' && (entry[1] === INDEFINITE_TASK_SNOOZE ||
        (entry[1] > Date.now() && entry[1] <= 8.64e15)))
    : [];
  return {
    version: 1,
    projectId:
      typeof value.projectId === 'string' && value.projectId.trim().length > 0
        ? value.projectId
        : ALL_PROJECTS_FILTER,
    status: isTaskQueueStatusFilter(value.status) ? value.status : 'all',
    showArchived: typeof value.showArchived === 'boolean' ? value.showArchived : false,
    showBlockedTasks: typeof value.showBlockedTasks === 'boolean' ? value.showBlockedTasks : value.showAllTasks === true,
    showWithoutInteraction: typeof value.showWithoutInteraction === 'boolean' ? value.showWithoutInteraction : DEFAULT_IMPLEMENT_VIEW_FILTERS.showWithoutInteraction,
    ...(snoozes.length > 0 && { snoozedUntilByTaskId: Object.fromEntries(snoozes) }),
    ...(typeof value.snoozeShortcutMinutes === 'number' && Number.isSafeInteger(value.snoozeShortcutMinutes) &&
      value.snoozeShortcutMinutes > 0 && Date.now() + value.snoozeShortcutMinutes * 60_000 <= 8.64e15 &&
      { snoozeShortcutMinutes: value.snoozeShortcutMinutes }),
  };
};

export const normalizeArchivedViewFilter = (
  value: unknown,
  fallback: ArchivedViewFilter,
): ArchivedViewFilter => {
  if (!isRecord(value) || value.version !== 1) {
    return { ...fallback };
  }
  return {
    version: 1,
    showArchived: typeof value.showArchived === 'boolean'
      ? value.showArchived
      : fallback.showArchived,
  };
};

export const resolveAvailableProjectFilter = (
  projectId: string,
  availableProjectIds: Iterable<string>,
): string => {
  if (projectId === ALL_PROJECTS_FILTER) return projectId;
  return new Set(availableProjectIds).has(projectId)
    ? projectId
    : ALL_PROJECTS_FILTER;
};
