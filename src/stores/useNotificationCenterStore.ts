import { sanitizeWorkflowNotificationNavigation, type WorkflowNotificationNavigation } from '../services/workflowNotificationNavigation';
import { create } from 'zustand';
import { PREF_KEYS, savePreference } from '../services/preferences';
import {
  type NotificationActionButtonVariant,
  type NotificationVariant,
  type NotificationTemplateSnapshot,
} from '../components/ui/notifications';
import type { NotificationCategory } from '../services/notificationChannels';
import {
  getTooManyOpenFilesNotificationKey,
  isTooManyOpenFilesMessage,
} from '../services/resourcePressureBackoff';

export type NotificationLevel = 'info' | 'warning' | 'error';
export type NotificationCenterToastId = string | number;

export interface NotificationCenterSessionAction {
  label: string;
  variant: NotificationActionButtonVariant;
  dismissOnSuccess: boolean;
  onClick: () => void | Promise<void>;
}

export interface NotificationCenterItemInput extends NotificationTemplateSnapshot {
  id: string;
  level: NotificationLevel;
  createdAt: string;
  readAt?: string | null;
  sessionActions?: NotificationCenterSessionAction[];
  sessionToastId?: NotificationCenterToastId | null;
  pendingActionIndex?: number | null;
}

export interface NotificationCenterItem {
  workflowNavigation?: WorkflowNotificationNavigation;
  id: string;
  level: NotificationLevel;
  variant: NotificationVariant;
  category?: NotificationCategory;
  title: string;
  description?: string;
  createdAt: string;
  readAt: string | null;
  sessionActions?: NotificationCenterSessionAction[];
  sessionToastId?: NotificationCenterToastId | null;
  pendingActionIndex?: number | null;
}

interface NotificationCenterStore {
  items: NotificationCenterItem[];
  isCenterOpen: boolean;
  setCenterOpen: (open: boolean) => void;
  upsertItem: (item: NotificationCenterItemInput) => void;
  setItemPendingAction: (id: string, pendingActionIndex: number | null) => void;
  removeItem: (id: string) => void;
  clearAll: () => void;
  markAllRead: () => void;
}

// Historical notifications are bounded independently from live workflow requests.
// A pending request remains available until reconciliation proves it was resolved.
export const NOTIFICATION_CENTER_MAX_HISTORY_ITEMS = 100;
export const NOTIFICATION_CENTER_MAX_ITEMS = NOTIFICATION_CENTER_MAX_HISTORY_ITEMS;
// Keep startup persistence independent from the services chunk. The matching
// preference key remains PREF_KEYS.NOTIFICATION_CENTER_ITEMS for writes.
export const NOTIFICATION_CENTER_STORAGE_KEY = 'macro_notificationCenterItems';

const isNotificationLevel = (value: unknown): value is NotificationLevel =>
  value === 'info' || value === 'warning' || value === 'error';

const isNotificationVariant = (value: unknown): value is NotificationVariant =>
  value === 'informational' || value === 'actionable';

const isNotificationActionButtonVariant = (
  value: unknown
): value is NotificationActionButtonVariant =>
  value === 'primary' || value === 'secondary';

const isNotificationCategory = (value: unknown): value is NotificationCategory =>
  value === 'task_attention_required' ||
  value === 'task_run_completed' ||
  value === 'task_run_error' ||
  value === 'task_completed' ||
  value === 'git_sync_completed' ||
  value === 'git_sync_attention_required';

const isValidIsoDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value.trim()) return false;
  return Number.isFinite(new Date(value).getTime());
};

const isNotificationCenterToastId = (
  value: unknown
): value is NotificationCenterToastId =>
  typeof value === 'string' || typeof value === 'number';

const toNotificationCenterSessionActions = (
  value: unknown
): NotificationCenterSessionAction[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const actions = value.flatMap((entry): NotificationCenterSessionAction[] => {
    if (!entry || typeof entry !== 'object') {
      return [];
    }

    const action = entry as Partial<NotificationCenterSessionAction>;
    if (
      typeof action.label !== 'string' ||
      !action.label.trim() ||
      !isNotificationActionButtonVariant(action.variant) ||
      typeof action.onClick !== 'function'
    ) {
      return [];
    }

    return [
      {
        label: action.label.trim(),
        variant: action.variant,
        dismissOnSuccess: action.dismissOnSuccess !== false,
        onClick: action.onClick,
      },
    ];
  });

  return actions.length > 0 ? actions : undefined;
};

const getLocalStorage = (): Storage | null => {
  if (!('localStorage' in globalThis)) {
    return null;
  }

  return globalThis.localStorage ?? null;
};

const toNotificationCenterItem = (
  value: unknown
): NotificationCenterItem | null => {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const item = value as Partial<NotificationCenterItem>;
  if (
    typeof item.id !== 'string' ||
    !item.id.trim() ||
    !isNotificationLevel(item.level) ||
    typeof item.title !== 'string' ||
    !item.title.trim() ||
    !isValidIsoDate(item.createdAt)
  ) {
    return null;
  }

  const description =
    typeof item.description === 'string' && item.description.trim()
      ? item.description.trim()
      : undefined;
  const variant = isNotificationVariant(item.variant)
    ? item.variant
    : 'informational';
  const category = isNotificationCategory(item.category)
    ? item.category
    : undefined;
  const readAt = isValidIsoDate(item.readAt) ? item.readAt : null;
  const sessionActions =
    variant === 'actionable'
      ? toNotificationCenterSessionActions(
          (item as Partial<NotificationCenterItemInput>).sessionActions
        )
      : undefined;
  const sessionToastId =
    variant === 'actionable' &&
    isNotificationCenterToastId(
      (item as Partial<NotificationCenterItemInput>).sessionToastId
    )
      ? (item as Partial<NotificationCenterItemInput>).sessionToastId
      : null;
  const pendingActionIndex =
    sessionActions &&
    typeof (item as Partial<NotificationCenterItemInput>).pendingActionIndex === 'number' &&
    Number.isInteger((item as Partial<NotificationCenterItemInput>).pendingActionIndex) &&
    (item as Partial<NotificationCenterItemInput>).pendingActionIndex! >= 0 &&
    (item as Partial<NotificationCenterItemInput>).pendingActionIndex! < sessionActions.length
      ? (item as Partial<NotificationCenterItemInput>).pendingActionIndex
      : null;

  return {
    id: item.id.trim(),
    level: item.level,
    variant,
    category,
    title: item.title.trim(),
    ...(description ? { description } : {}),
    createdAt: item.createdAt,
    ...(variant === 'actionable' && (category === 'task_attention_required' || category === 'task_run_error' || category === 'task_run_completed')
      ? { workflowNavigation: sanitizeWorkflowNotificationNavigation(item.workflowNavigation) }
      : {}),
    readAt,
    ...(sessionActions ? { sessionActions } : {}),
    ...(sessionToastId !== null ? { sessionToastId } : {}),
    ...(pendingActionIndex !== null ? { pendingActionIndex } : {}),
  };
};

export const sanitizeNotificationCenterItems = (value: unknown): NotificationCenterItem[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalizedItems = value
    .flatMap((entry): NotificationCenterItem[] => {
      const item = toNotificationCenterItem(entry);
      return item ? [item] : [];
    })
    .filter((item) => !`${item.title} ${item.description ?? ''}`.includes(
      'Desktop transport requires Tauri IPC; use VITE_BACKEND_TRANSPORT=remote for web/mobile runtimes'
    ))
    .map(normalizeLegacyNotificationCenterItem);

  return retainNotificationCenterItems(coalesceNotificationCenterItems(normalizedItems));
};

const normalizeLegacyNotificationCenterItem = (
  item: NotificationCenterItem
): NotificationCenterItem => {
  if (
    item.id !== getTooManyOpenFilesNotificationKey() &&
    (isTooManyOpenFilesMessage(item.title) || isTooManyOpenFilesMessage(item.description))
  ) {
    return {
      ...item,
      id: getTooManyOpenFilesNotificationKey(),
      title: 'Macro is temporarily overloaded',
      description:
        item.description ||
        'The system has too many files open, so Macro paused automatic repository refreshes before retrying.',
      level: item.level === 'error' ? 'warning' : item.level,
    };
  }

  if (
    item.id !== 'architect-plan-metadata:missing' &&
    (item.title === 'Something needs attention' || item.id.startsWith('implement-task-error:Plan not found'))
  ) {
    const description = item.description || '';
    if (description.toLowerCase().includes('plan not found')) {
      return {
        ...item,
        id: 'architect-plan-metadata:missing',
        title: 'Plan metadata is incomplete',
        level: item.level === 'error' ? 'warning' : item.level,
      };
    }
  }

  return item;
};

const coalesceNotificationCenterItems = (
  items: NotificationCenterItem[]
): NotificationCenterItem[] => {
  const byId = new Map<string, NotificationCenterItem>();

  for (const item of items) {
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, item);
      continue;
    }

    const itemTime = new Date(item.createdAt).getTime();
    const existingTime = new Date(existing.createdAt).getTime();
    byId.set(item.id, itemTime >= existingTime ? item : existing);
  }

  return Array.from(byId.values());
};

const sortNotificationCenterItems = (
  items: NotificationCenterItem[],
): NotificationCenterItem[] =>
  items.sort(
    (left, right) =>
      new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime(),
  );

export const isWorkflowAttentionActionSource = (
  item: NotificationCenterItem,
): boolean =>
  item.variant === 'actionable' &&
  (item.workflowNavigation?.kind === 'run'
    ? Boolean(item.workflowNavigation.requestId || item.workflowNavigation.instanceId)
    : item.category === 'task_attention_required' && item.workflowNavigation !== undefined);

const retainNotificationCenterItems = (
  items: NotificationCenterItem[],
): NotificationCenterItem[] => {
  const pendingWorkflowItems: NotificationCenterItem[] = [];
  const historyItems: NotificationCenterItem[] = [];

  for (const item of sortNotificationCenterItems(items)) {
    if (isWorkflowAttentionActionSource(item)) {
      pendingWorkflowItems.push(item);
    } else if (historyItems.length < NOTIFICATION_CENTER_MAX_HISTORY_ITEMS) {
      historyItems.push(item);
    }
  }

  return sortNotificationCenterItems([
    ...pendingWorkflowItems,
    ...historyItems,
  ]);
};

export const readNotificationCenterItemsFromStorage = (): NotificationCenterItem[] => {
  const storage = getLocalStorage();
  if (!storage) {
    return [];
  }

  try {
    const raw = storage.getItem(NOTIFICATION_CENTER_STORAGE_KEY);
    if (!raw) {
      return [];
    }

    return sanitizeNotificationCenterItems(JSON.parse(raw));
  } catch {
    return [];
  }
};

export const hasUnreadNotifications = (items: NotificationCenterItem[]): boolean =>
  items.some((item) => item.readAt === null);

const toPersistedNotificationCenterItem = ({
  sessionActions: _sessionActions,
  sessionToastId: _sessionToastId,
  pendingActionIndex: _pendingActionIndex,
  ...item
}: NotificationCenterItem): NotificationCenterItemInput => item;

let notificationCenterPersistenceTail: Promise<void> | null = null;

const persistNotificationCenterItems = (items: NotificationCenterItem[]): void => {
  const persistedItems = items.map(toPersistedNotificationCenterItem);

  try {
    getLocalStorage()?.setItem(
      NOTIFICATION_CENTER_STORAGE_KEY,
      JSON.stringify(persistedItems)
    );
  } catch {
    // The shared preference writer can still persist through the desktop state manager.
  }

  const persist = () => savePreference(PREF_KEYS.NOTIFICATION_CENTER_ITEMS, persistedItems);
  const operation = notificationCenterPersistenceTail
    ? notificationCenterPersistenceTail.catch(() => undefined).then(persist)
    : persist();
  notificationCenterPersistenceTail = operation;

  void operation
    .finally(() => {
      if (notificationCenterPersistenceTail === operation) {
        notificationCenterPersistenceTail = null;
      }
    })
    .catch(() => undefined);
};

const markNotificationItemsRead = (
  items: NotificationCenterItem[],
  readAt: string
): NotificationCenterItem[] => {
  let didChange = false;

  const nextItems = items.map((item) => {
    if (item.readAt) {
      return item;
    }

    didChange = true;
    return {
      ...item,
      readAt,
    };
  });

  return didChange ? nextItems : items;
};

const initialItems = readNotificationCenterItemsFromStorage();

export const useNotificationCenterStore = create<NotificationCenterStore>((set, get) => ({
  items: initialItems,
  isCenterOpen: false,

  setCenterOpen: (open) => {
    if (!open) {
      set({ isCenterOpen: false });
      return;
    }

    const currentItems = get().items;
    const nextItems = markNotificationItemsRead(currentItems, new Date().toISOString());

    set({
      isCenterOpen: true,
      items: nextItems,
    });

    if (nextItems !== currentItems) {
      persistNotificationCenterItems(nextItems);
    }
  },

  upsertItem: (item) => {
    const normalizedItem = toNotificationCenterItem(item);
    if (!normalizedItem) {
      return;
    }

    const existingItem = get().items.find((currentItem) => currentItem.id === normalizedItem.id);
    const nextItem: NotificationCenterItem =
      normalizedItem.variant === 'actionable'
        ? {
            ...normalizedItem,
            ...(normalizedItem.sessionActions
              ? { sessionActions: normalizedItem.sessionActions }
              : existingItem?.sessionActions
                ? { sessionActions: existingItem.sessionActions }
                : {}),
            ...(normalizedItem.sessionToastId !== undefined
              ? normalizedItem.sessionToastId !== null
                ? { sessionToastId: normalizedItem.sessionToastId }
                : {}
              : existingItem?.sessionToastId !== undefined &&
                  existingItem.sessionToastId !== null
                ? { sessionToastId: existingItem.sessionToastId }
                : {}),
            ...((normalizedItem.pendingActionIndex ?? null) !== null
              ? { pendingActionIndex: normalizedItem.pendingActionIndex }
              : existingItem?.pendingActionIndex !== undefined &&
                  existingItem.pendingActionIndex !== null
                ? { pendingActionIndex: existingItem.pendingActionIndex }
                : {}),
          }
        : normalizedItem;

    const nextItems = retainNotificationCenterItems([
      nextItem,
      ...get().items.filter((existingItem) => existingItem.id !== normalizedItem.id),
    ]);

    set({ items: nextItems });
    persistNotificationCenterItems(nextItems);
  },

  setItemPendingAction: (id, pendingActionIndex) => {
    const currentItems = get().items;
    let didChange = false;

    const nextItems = currentItems.map((item) => {
      if (item.id !== id) {
        return item;
      }

      const actionCount = item.workflowNavigation ? 1 : (item.sessionActions?.length ?? 0);
      if (actionCount === 0) {
        return item;
      }

      const nextPendingActionIndex =
        typeof pendingActionIndex === 'number' &&
        pendingActionIndex >= 0 &&
        pendingActionIndex < actionCount
          ? pendingActionIndex
          : null;

      if ((item.pendingActionIndex ?? null) === nextPendingActionIndex) {
        return item;
      }

      didChange = true;

      if (nextPendingActionIndex === null) {
        const { pendingActionIndex: _pendingActionIndex, ...rest } = item;
        return rest;
      }

      return {
        ...item,
        pendingActionIndex: nextPendingActionIndex,
      };
    });

    if (!didChange) {
      return;
    }

    set({ items: nextItems });
    persistNotificationCenterItems(nextItems);
  },

  removeItem: (id) => {
    const currentItems = get().items;
    const nextItems = currentItems.filter((item) => item.id !== id);

    if (nextItems.length === currentItems.length) {
      return;
    }

    set({ items: nextItems });
    persistNotificationCenterItems(nextItems);
  },

  clearAll: () => {
    if (get().items.length === 0) {
      return;
    }

    set({ items: [] });
    persistNotificationCenterItems([]);
  },

  markAllRead: () => {
    const currentItems = get().items;
    const nextItems = markNotificationItemsRead(currentItems, new Date().toISOString());

    if (nextItems === currentItems) {
      return;
    }

    set({ items: nextItems });
    persistNotificationCenterItems(nextItems);
  },
}));
