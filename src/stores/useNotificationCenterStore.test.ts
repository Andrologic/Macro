import { beforeEach, describe, expect, it, mock } from 'bun:test';
import type { NotificationCenterItem } from './useNotificationCenterStore';
import { isPreferenceValueValid } from '../services/preferenceValidation';

interface LocalStorageMock {
  clear: () => void;
  getItem: (key: string) => string | null;
  key: (index: number) => string | null;
  removeItem: (key: string) => void;
  setItem: (key: string, value: string) => void;
  readonly length: number;
}

const createLocalStorageMock = (): LocalStorageMock => {
  const store = new Map<string, string>();

  return {
    clear: () => store.clear(),
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    key: (index) => Array.from(store.keys())[index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
    get length() {
      return store.size;
    },
  };
};

const localStorageMock = createLocalStorageMock();

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  configurable: true,
  writable: true,
});

let importCounter = 0;

const createNotificationItem = (
  index: number,
  overrides: Record<string, unknown> = {}
) => ({
  id: `notification-${index}`,
  level: 'info' as const,
  variant: 'informational' as const,
  title: `Notification ${index}`,
  createdAt: new Date(Date.UTC(2026, 2, 20, 12, 0, index)).toISOString(),
  readAt: null,
  ...overrides,
});

const loadNotificationCenterStore = async () => {
  const actualPreferences = await import(
    `../services/preferences.ts?notification-center-preferences-test=${importCounter + 1}`
  );

  mock.module('../services/preferences', () => ({
    ...actualPreferences,
    savePreference: async (key: string, value: unknown) => {
      localStorageMock.setItem(`macro_${key}`, JSON.stringify(value));
    },
  }));
  importCounter += 1;
  return import(`./useNotificationCenterStore.ts?notification-test=${importCounter}`);
};

describe('useNotificationCenterStore', () => {
  let notificationStore: Awaited<ReturnType<typeof loadNotificationCenterStore>>;

  beforeEach(() => {
    mock.restore();
    localStorageMock.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      value: localStorageMock,
      configurable: true,
      writable: true,
    });
  });

  beforeEach(async () => {
    notificationStore = await loadNotificationCenterStore();
    notificationStore.useNotificationCenterStore.setState({
      items: [],
      isCenterOpen: false,
    });
  });

  it('restores only typed workflow navigation and drops executable or extra persisted data', async () => {
    notificationStore = await loadNotificationCenterStore();
    notificationStore.useNotificationCenterStore.getState().upsertItem(createNotificationItem(1, {
      variant: 'actionable', category: 'task_attention_required',
      workflowNavigation: { kind: 'conversation', requestKind: 'questionnaire', conversationId: 'conversation-1', secret: 'not-persisted' },
      sessionActions: [{ label: 'Open', variant: 'primary', dismissOnSuccess: true, onClick: () => undefined }],
    }));
    const raw = localStorageMock.getItem(notificationStore.NOTIFICATION_CENTER_STORAGE_KEY)!;
    expect(raw).not.toContain('secret');
    expect(raw).not.toContain('sessionActions');
    const restarted = await loadNotificationCenterStore();
    expect(restarted.useNotificationCenterStore.getState().items[0]?.workflowNavigation).toEqual({ kind: 'conversation', requestKind: 'questionnaire', conversationId: 'conversation-1' });
    expect(restarted.useNotificationCenterStore.getState().items[0]?.sessionActions).toBeUndefined();
    expect(restarted.sanitizeNotificationCenterItems([createNotificationItem(2, {
      variant: 'actionable', category: 'task_attention_required',
      workflowNavigation: { kind: 'approveTool', toolCallId: 'tool-1' },
    })])[0]?.workflowNavigation).toBeUndefined();
    expect(restarted.sanitizeNotificationCenterItems([createNotificationItem(3, {
      variant: 'actionable', category: 'task_attention_required',
      workflowNavigation: {
        kind: 'review',
        taskId: 'task-3',
        catalogLoadId: 'catalog-load-3',
        catalogScope: {
          selectedGroupId: 'group-1',
          selectedProjectId: null,
        },
      },
    })])[0]?.workflowNavigation).toBeUndefined();
  });

  it('upserts info, warning, and error items with newest first', () => {
    const store = notificationStore.useNotificationCenterStore.getState();

    store.upsertItem(
      createNotificationItem(1, {
        title: 'Info toast',
        description: 'Helpful context',
      })
    );
    store.upsertItem(
      createNotificationItem(2, {
        id: 'warning-toast',
        level: 'warning',
        title: 'Warning toast',
      })
    );
    store.upsertItem(
      createNotificationItem(3, {
        id: 'error-toast',
        level: 'error',
        title: 'Error toast',
        description: 'Action required',
      })
    );

    const items = notificationStore.useNotificationCenterStore.getState().items;
    expect(items).toHaveLength(3);
    expect(items[0].level).toBe('error');
    expect(items[0].variant).toBe('informational');
    expect(items[1].level).toBe('warning');
    expect(items[2].level).toBe('info');
    expect(items[2].description).toBe('Helpful context');
  });

  it('persists a notification without a description as a valid preference', () => {
    const store = notificationStore.useNotificationCenterStore.getState();
    store.upsertItem(createNotificationItem(1));

    expect(isPreferenceValueValid(
      'notificationCenterItems',
      notificationStore.useNotificationCenterStore.getState().items,
      [],
    )).toBe(true);
  });

  it('trims history to the configured maximum', () => {
    const store = notificationStore.useNotificationCenterStore.getState();

    for (let index = 0; index < notificationStore.NOTIFICATION_CENTER_MAX_ITEMS + 5; index += 1) {
      store.upsertItem(createNotificationItem(index));
    }

    const items = notificationStore.useNotificationCenterStore.getState().items;
    expect(items).toHaveLength(notificationStore.NOTIFICATION_CENTER_MAX_ITEMS);
    expect(items[0].title).toBe(`Notification ${notificationStore.NOTIFICATION_CENTER_MAX_ITEMS + 4}`);
    expect(items.at(-1)?.title).toBe('Notification 5');
  });

  it('restores a run target without persisting session callbacks or tool parameters', async () => {
    const navigation = { kind: 'run', runKey: 'run-key', requestId: 'request' };
    notificationStore.useNotificationCenterStore.getState().upsertItem(createNotificationItem(1, {
      variant: 'actionable', category: 'task_attention_required',
      workflowNavigation: { ...navigation, parameters: { synthetic: true } },
      sessionActions: [{ label: 'Open', variant: 'primary', onClick: () => undefined }],
    }));
    const restarted = await loadNotificationCenterStore();
    const [item] = restarted.useNotificationCenterStore.getState().items;
    expect(item.workflowNavigation).toEqual(navigation);
    expect(item.sessionActions).toBeUndefined();
    expect(restarted.isWorkflowAttentionActionSource(item)).toBe(true);
    expect(isPreferenceValueValid('notificationCenterItems', [item], [])).toBe(true);
  });

  it('keeps active workflow requests beyond the history limit across restart', async () => {
    const store = notificationStore.useNotificationCenterStore.getState();
    const activeRequestCount = notificationStore.NOTIFICATION_CENTER_MAX_HISTORY_ITEMS + 17;

    for (let index = 0; index < activeRequestCount; index += 1) {
      store.upsertItem(createNotificationItem(index, {
        id: `workflow-attention:approval:conversation-${index}:tool-${index}`,
        variant: 'actionable',
        category: 'task_attention_required',
        workflowNavigation: {
          kind: 'conversation',
          requestKind: 'approval',
          conversationId: `conversation-${index}`,
        },
      }));
    }
    for (
      let index = activeRequestCount;
      index < activeRequestCount + notificationStore.NOTIFICATION_CENTER_MAX_HISTORY_ITEMS + 5;
      index += 1
    ) {
      store.upsertItem(createNotificationItem(index));
    }

    const items = notificationStore.useNotificationCenterStore.getState().items;
    expect(items.filter(notificationStore.isWorkflowAttentionActionSource)).toHaveLength(
      activeRequestCount,
    );
    expect(items.filter((item: NotificationCenterItem) => !notificationStore.isWorkflowAttentionActionSource(item))).toHaveLength(
      notificationStore.NOTIFICATION_CENTER_MAX_HISTORY_ITEMS,
    );

    notificationStore = await loadNotificationCenterStore();
    const restartedItems = notificationStore.useNotificationCenterStore.getState().items;
    expect(restartedItems.filter(notificationStore.isWorkflowAttentionActionSource)).toHaveLength(
      activeRequestCount,
    );
    expect(restartedItems.filter((item: NotificationCenterItem) => !notificationStore.isWorkflowAttentionActionSource(item))).toHaveLength(
      notificationStore.NOTIFICATION_CENTER_MAX_HISTORY_ITEMS,
    );
    expect(restartedItems).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'workflow-attention:approval:conversation-0:tool-0',
        workflowNavigation: {
          kind: 'conversation',
          requestKind: 'approval',
          conversationId: 'conversation-0',
        },
      }),
    ]));
  });

  it('marks all items as read when the center opens', () => {
    const store = notificationStore.useNotificationCenterStore.getState();
    store.upsertItem(createNotificationItem(1, { title: 'Unread one' }));
    store.upsertItem(createNotificationItem(2, { level: 'error', title: 'Unread two' }));

    expect(
      notificationStore.useNotificationCenterStore.getState().items.every(
        (item: { readAt: string | null }) => item.readAt === null
      )
    ).toBe(true);

    store.setCenterOpen(true);

    expect(notificationStore.useNotificationCenterStore.getState().isCenterOpen).toBe(true);
    expect(
      notificationStore.useNotificationCenterStore.getState().items.every(
        (item: { readAt: string | null }) => item.readAt !== null
      )
    ).toBe(true);
  });

  it('keeps the unread indicator and startup persistence aligned after read and clear actions', () => {
    const store = notificationStore.useNotificationCenterStore.getState();
    store.upsertItem(createNotificationItem(1, { title: 'Unread one' }));

    expect(
      notificationStore.hasUnreadNotifications(
        notificationStore.useNotificationCenterStore.getState().items
      )
    ).toBe(true);

    store.markAllRead();

    const readItems = notificationStore.useNotificationCenterStore.getState().items;
    expect(notificationStore.hasUnreadNotifications(readItems)).toBe(false);
    expect(
      JSON.parse(
        localStorageMock.getItem(notificationStore.NOTIFICATION_CENTER_STORAGE_KEY)!
      )[0].readAt
    ).not.toBeNull();

    store.upsertItem(createNotificationItem(2, { title: 'Unread two' }));
    expect(
      notificationStore.hasUnreadNotifications(
        notificationStore.useNotificationCenterStore.getState().items
      )
    ).toBe(true);

    store.clearAll();

    expect(
      notificationStore.hasUnreadNotifications(
        notificationStore.useNotificationCenterStore.getState().items
      )
    ).toBe(false);
    expect(
      JSON.parse(
        localStorageMock.getItem(notificationStore.NOTIFICATION_CENTER_STORAGE_KEY)!
      )
    ).toEqual([]);
  });

  it('preserves provided read state when items are upserted', () => {
    const store = notificationStore.useNotificationCenterStore.getState();
    store.setCenterOpen(true);
    const createdAt = '2026-03-20T12:00:42.000Z';
    store.upsertItem(
      createNotificationItem(42, {
        level: 'warning',
        title: 'Already read',
        createdAt,
        readAt: createdAt,
      })
    );

    const item = notificationStore.useNotificationCenterStore.getState().items[0];
    expect(item.readAt).toBe(item.createdAt);
  });

  it('removes a single item and clears the full list', () => {
    const store = notificationStore.useNotificationCenterStore.getState();
    store.upsertItem(createNotificationItem(1, { title: 'First' }));
    store.upsertItem(createNotificationItem(2, { level: 'error', title: 'Second' }));

    const secondId = notificationStore.useNotificationCenterStore.getState().items[0].id;
    store.removeItem(secondId);

    expect(
      notificationStore.useNotificationCenterStore.getState().items.map(
        (item: { title: string }) => item.title
      )
    ).toEqual(['First']);

    store.clearAll();
    expect(notificationStore.useNotificationCenterStore.getState().items).toEqual([]);
  });

  it('persists items to the dedicated preference storage key and hydrates them back', () => {
    const store = notificationStore.useNotificationCenterStore.getState();
    store.upsertItem(
      createNotificationItem(1, {
        title: 'Persisted',
        description: 'Saved locally',
      })
    );

    const persistedRaw = localStorageMock.getItem(notificationStore.NOTIFICATION_CENTER_STORAGE_KEY);
    expect(persistedRaw).not.toBeNull();

    const hydrated = notificationStore.readNotificationCenterItemsFromStorage();
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0]).toMatchObject({
      level: 'info',
      variant: 'informational',
      title: 'Persisted',
      description: 'Saved locally',
    });
  });

  it('keeps actionable session actions in memory while stripping them from persistence', () => {
    const store = notificationStore.useNotificationCenterStore.getState();
    const action = async () => undefined;

    store.upsertItem(
      createNotificationItem(8, {
        id: 'actionable-item',
        level: 'warning',
        variant: 'actionable',
        title: 'Needs attention',
        sessionActions: [
          {
            label: 'Create',
            variant: 'primary',
            dismissOnSuccess: true,
            onClick: action,
          },
        ],
        sessionToastId: 'toast-actionable',
        pendingActionIndex: 0,
      })
    );

    expect(notificationStore.useNotificationCenterStore.getState().items[0]).toMatchObject({
      id: 'actionable-item',
      sessionToastId: 'toast-actionable',
      pendingActionIndex: 0,
      sessionActions: [
        expect.objectContaining({
          label: 'Create',
          variant: 'primary',
          dismissOnSuccess: true,
          onClick: action,
        }),
      ],
    });

    const persistedRaw = localStorageMock.getItem(
      notificationStore.NOTIFICATION_CENTER_STORAGE_KEY
    );
    expect(persistedRaw).not.toBeNull();
    expect(persistedRaw).not.toContain('sessionActions');
    expect(persistedRaw).not.toContain('toast-actionable');

    expect(notificationStore.readNotificationCenterItemsFromStorage()).toEqual([
      {
        id: 'actionable-item',
        level: 'warning',
        variant: 'actionable',
        title: 'Needs attention',
        createdAt: '2026-03-20T12:00:08.000Z',
        readAt: null,
      },
    ]);
  });

  it('replaces an existing item when the same id is upserted again', () => {
    const store = notificationStore.useNotificationCenterStore.getState();

    store.upsertItem(createNotificationItem(1, { title: 'Initial title' }));
    store.upsertItem(
      createNotificationItem(5, {
        id: 'notification-1',
        level: 'error',
        title: 'Updated title',
        description: 'Updated description',
      })
    );

    expect(notificationStore.useNotificationCenterStore.getState().items).toEqual([
      {
        id: 'notification-1',
        level: 'error',
        variant: 'informational',
        title: 'Updated title',
        description: 'Updated description',
        createdAt: '2026-03-20T12:00:05.000Z',
        readAt: null,
      },
    ]);
  });

  it('defaults older persisted items to the informational variant', () => {
    localStorageMock.setItem(
      notificationStore.NOTIFICATION_CENTER_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'legacy-item',
          level: 'warning',
          title: 'Legacy notification',
          createdAt: '2026-03-20T12:00:00.000Z',
          readAt: null,
        },
      ])
    );

    expect(notificationStore.readNotificationCenterItemsFromStorage()).toEqual([
      {
        id: 'legacy-item',
        level: 'warning',
        variant: 'informational',
        title: 'Legacy notification',
        createdAt: '2026-03-20T12:00:00.000Z',
        readAt: null,
      },
    ]);
  });

  it('sanitizes invalid stored payloads before hydration', () => {
    localStorageMock.setItem(
      notificationStore.NOTIFICATION_CENTER_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'valid-1',
          level: 'warning',
          title: 'Keep me',
          createdAt: '2026-03-20T12:00:00.000Z',
          readAt: null,
        },
        {
          id: 'invalid-level',
          level: 'success',
          title: 'Drop me',
          createdAt: '2026-03-20T12:01:00.000Z',
          readAt: null,
        },
      ])
    );

    expect(
      notificationStore.sanitizeNotificationCenterItems(
        JSON.parse(localStorageMock.getItem(notificationStore.NOTIFICATION_CENTER_STORAGE_KEY)!)
      )
    ).toEqual([
      {
        id: 'valid-1',
        level: 'warning',
        variant: 'informational',
        title: 'Keep me',
        createdAt: '2026-03-20T12:00:00.000Z',
        readAt: null,
      },
    ]);
  });

  it('coalesces legacy too-many-open-files notifications into one stable item', () => {
    const items = notificationStore.sanitizeNotificationCenterItems([
      createNotificationItem(1, {
        id: 'implement-task-error:Failed to read workspace state: Too many open files (os error 24)',
        level: 'error',
        title: 'Something needs attention',
        description: 'Failed to read workspace state: Too many open files (os error 24)',
      }),
      createNotificationItem(2, {
        id: 'another-resource-pressure-id',
        level: 'warning',
        title: 'Too many open files',
      }),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'implement-task-error:too-many-open-files',
      level: 'warning',
      title: 'Macro is temporarily overloaded',
    });
  });

  it('normalizes legacy plan-not-found generic notifications', () => {
    const items = notificationStore.sanitizeNotificationCenterItems([
      createNotificationItem(1, {
        id: 'implement-task-error:Plan not found: plan-1',
        level: 'error',
        title: 'Something needs attention',
        description: 'Plan not found: plan-1',
      }),
    ]);

    expect(items).toEqual([
      expect.objectContaining({
        id: 'architect-plan-metadata:missing',
        level: 'warning',
        title: 'Plan metadata is incomplete',
      }),
    ]);
  });

  it('drops the obsolete web transport setup notification', () => {
    const items = notificationStore.sanitizeNotificationCenterItems([
      createNotificationItem(1, {
        id: 'legacy-browser-transport',
        level: 'error',
        title: 'Desktop transport requires Tauri IPC; use VITE_BACKEND_TRANSPORT=remote for web/mobile runtimes',
      }),
    ]);

    expect(items).toEqual([]);
  });
});
