import { installNotificationNavigation } from '../../services/notificationNavigation';
import { installNotificationPreferences } from '../../services/notificationPreferences';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, createElement, forwardRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Toaster as ToasterComponent } from './Toaster';
import type * as ToastServiceModule from './toastService';
import type * as ToastBatchControllerModule from './toastBatchController';
import type { useAppStore as UseAppStoreHook } from '../../stores/useAppStore';
import type { useNotificationCenterStore as UseNotificationCenterStoreHook } from '../../stores/useNotificationCenterStore';
import type { NotificationChannelModes } from '../../services/notificationChannels';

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

const sonnerToastMock = Object.assign(
  mock((_message?: unknown, _data?: unknown) => 'default-id'),
  {
    success: mock((_message?: unknown, _data?: unknown) => 'success-id'),
    info: mock((_message?: unknown, _data?: unknown) => 'info-id'),
    warning: mock((_message?: unknown, _data?: unknown) => 'warning-id'),
    error: mock((_message?: unknown, _data?: unknown) => 'error-id'),
    message: mock((_message?: unknown, _data?: unknown) => 'message-id'),
    loading: mock((_message?: unknown, _data?: unknown) => 'loading-id'),
    custom: mock((_jsx?: unknown, _data?: unknown) => 'custom-id'),
    promise: mock((promiseInput: Promise<unknown> | (() => Promise<unknown>)) => {
      const promise = typeof promiseInput === 'function' ? promiseInput() : promiseInput;
      return {
        unwrap: () => promise,
      };
    }),
    dismiss: mock((_id?: unknown) => 'dismissed-id'),
    getHistory: mock(() => []),
    getToasts: mock(() => []),
  }
);

const SonnerToasterMock = mock((_props?: unknown) => undefined);

const maybeSendDesktopNotificationMock = mock(async (_input?: unknown, _signal?: AbortSignal): Promise<'sent' | 'duplicate' | 'unavailable'> => 'sent');
let desktopNotificationRuntimeSupported = true;
let desktopNotificationStatus: 'granted' | 'denied' = 'granted';

const defaultNotificationChannelModes: NotificationChannelModes = {
  task_attention_required: 'both',
  task_run_completed: 'desktop',
  task_run_error: 'both',
  task_completed: 'both',
  git_sync_completed: 'desktop',
  git_sync_attention_required: 'both',
};

const registerToasterMocks = () => {
  mock.module('sonner', () => ({
    toast: sonnerToastMock,
    Toaster: forwardRef<HTMLElement, Record<string, unknown>>(function SonnerToasterTestDouble(
      props,
      ref
    ) {
      SonnerToasterMock(props);
      return createElement('section', { ref, 'data-testid': 'sonner-toaster-mock' });
    }),
  }));

  mock.module('../../services/desktopNotifications', () => ({
    maybeSendDesktopNotification: maybeSendDesktopNotificationMock,
    deliverDesktopNotification: maybeSendDesktopNotificationMock,
    cancelDesktopNotification: () => undefined,
    isDesktopNotificationRuntimeSupported: () => desktopNotificationRuntimeSupported,
    sendDesktopNotificationPreview: maybeSendDesktopNotificationMock,
    getDesktopNotificationStatus: () => desktopNotificationStatus,
    initializeDesktopNotifications: async () => undefined,
    subscribeDesktopNotificationStatus: () => () => undefined,
  }));
};

let Toaster!: typeof ToasterComponent;
let toast!: typeof ToastServiceModule.toast;
let notify!: typeof ToastServiceModule.notify;
let __testables!: typeof ToastServiceModule.__testables;
let TOAST_BATCH_DURATION_MS!: typeof ToastBatchControllerModule.TOAST_BATCH_DURATION_MS;
let clearToastBatch!: typeof ToastBatchControllerModule.clearToastBatch;
let getToastBatchSnapshot!: typeof ToastBatchControllerModule.getToastBatchSnapshot;
let registerToastInBatch!: typeof ToastBatchControllerModule.registerToastInBatch;
let useAppStore!: typeof UseAppStoreHook;
let useNotificationCenterStore!: typeof UseNotificationCenterStoreHook;
let initialAppStoreState: ReturnType<typeof useAppStore.getState> | null = null;
let importCounter = 0;
let releasePreferences: (() => void) | undefined;
let releaseRenderer: (() => void) | undefined;

const loadToasterModules = async () => {
  releasePreferences?.();
  releaseRenderer?.();
  registerToasterMocks();

  importCounter += 1;

  const appStoreModule = await import(`../../stores/useAppStore.ts?toaster-store-test=${importCounter}`);
  mock.module('../../stores/useAppStore', () => ({
    ...appStoreModule,
  }));

  const notificationCenterStoreModule = await import(
    `../../stores/useNotificationCenterStore.ts?toaster-notification-center-store-test=${importCounter}`
  );
  mock.module('../../stores/useNotificationCenterStore', () => ({
    ...notificationCenterStoreModule,
  }));

  const toastBatchControllerModule = await import(
    `./toastBatchController.ts?toaster-toast-batch-controller-test=${importCounter}`
  );
  mock.module('./toastBatchController', () => ({
    ...toastBatchControllerModule,
  }));

  const toastServiceModule = await import(`./toastService.tsx?toaster-toast-service-test=${importCounter}`);
  mock.module('./toastService', () => ({
    ...toastServiceModule,
  }));

  ({ Toaster } = await import(`./Toaster.tsx?toaster-test=${importCounter}`));
  ({ toast, notify, __testables } = toastServiceModule);
  ({
    TOAST_BATCH_DURATION_MS,
    clearToastBatch,
    getToastBatchSnapshot,
    registerToastInBatch,
  } = toastBatchControllerModule);
  ({ useAppStore } = appStoreModule);
  ({ useNotificationCenterStore } = notificationCenterStoreModule);
  initialAppStoreState = useAppStore.getState();
  releasePreferences = installNotificationPreferences(() => useAppStore.getState());
  releaseRenderer = toastServiceModule.attachNotificationRenderer();
};

const renderCustomToastAt = (index = -1): string => {
  const renderToast =
    sonnerToastMock.custom.mock.calls.at(index)?.[0] as
      | ((id: string | number) => unknown)
      | undefined;

  if (!renderToast) {
    throw new Error('Expected a custom toast render function.');
  }

  return renderToStaticMarkup(renderToast('actionable-toast') as never);
};

describe('toast wrapper', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(async () => {
    await loadToasterModules();
    desktopNotificationRuntimeSupported = true;
    desktopNotificationStatus = 'granted';
    localStorageMock.clear();
    clearToastBatch();
    useNotificationCenterStore.setState({
      items: [],
      isCenterOpen: false,
    });
    useAppStore.setState({
      ...useAppStore.getState(),
      notificationChannelModes: defaultNotificationChannelModes,
      inAppNotificationsEnabled: true,
      activeThemeId: 'macro-dark',
    });

    sonnerToastMock.mockReset();
    sonnerToastMock.mockImplementation((_message?: unknown, _data?: unknown) => 'default-id');
    sonnerToastMock.success.mockReset();
    sonnerToastMock.success.mockImplementation((_message?: unknown, _data?: unknown) => 'success-id');
    sonnerToastMock.info.mockReset();
    sonnerToastMock.info.mockImplementation((_message?: unknown, _data?: unknown) => 'info-id');
    sonnerToastMock.warning.mockReset();
    sonnerToastMock.warning.mockImplementation((_message?: unknown, _data?: unknown) => 'warning-id');
    sonnerToastMock.error.mockReset();
    sonnerToastMock.error.mockImplementation((_message?: unknown, _data?: unknown) => 'error-id');
    sonnerToastMock.message.mockReset();
    sonnerToastMock.message.mockImplementation((_message?: unknown, _data?: unknown) => 'message-id');
    sonnerToastMock.loading.mockReset();
    sonnerToastMock.loading.mockImplementation((_message?: unknown, _data?: unknown) => 'loading-id');
    sonnerToastMock.custom.mockReset();
    sonnerToastMock.custom.mockImplementation((_jsx?: unknown, _data?: unknown) => 'custom-id');
    sonnerToastMock.promise.mockReset();
    sonnerToastMock.promise.mockImplementation((promiseInput: Promise<unknown> | (() => Promise<unknown>)) => {
      const promise = typeof promiseInput === 'function' ? promiseInput() : promiseInput;
      return {
        unwrap: () => promise,
      };
    });
    sonnerToastMock.dismiss.mockReset();
    sonnerToastMock.dismiss.mockImplementation((_id?: unknown) => 'dismissed-id');
    SonnerToasterMock.mockReset();
    SonnerToasterMock.mockImplementation((_props?: unknown) => undefined);
    maybeSendDesktopNotificationMock.mockReset();
    maybeSendDesktopNotificationMock.mockImplementation(async (_input?: unknown) => 'sent');

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      clearToastBatch();
      root?.unmount();
      await Promise.resolve();
    });

    container?.remove();
    container = null;
    root = null;
    if (initialAppStoreState) {
      useAppStore.setState(initialAppStoreState, true);
    }
    mock.restore();
  });

  it('mounts Sonner with the scoped toaster class used for stacked height rules', () => {
    renderToStaticMarkup(createElement(Toaster, { titleBarHeight: 56 }));

    expect(SonnerToasterMock).toHaveBeenCalledTimes(1);
    expect(SonnerToasterMock.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        className: 'macro-toaster',
        position: 'top-right',
        offset: { top: 72, right: 0 },
        mobileOffset: { top: 72, right: 0, left: 0 },
        duration: TOAST_BATCH_DURATION_MS,
        visibleToasts: 3,
        toastOptions: expect.objectContaining({
          classNames: expect.objectContaining({
            toast: expect.stringContaining('macro-toast'),
            info: 'macro-toast-info',
            warning: 'macro-toast-warning',
            error: 'macro-toast-error',
            success: 'macro-toast-success',
          }),
        }),
      })
    );
  });

  it('expands to reveal all active toasts and pauses the shared batch while hovered', async () => {
    await act(async () => {
      root?.render(createElement(Toaster, { titleBarHeight: 56 }));
      await Promise.resolve();
    });

    await act(async () => {
      registerToastInBatch('toast-a');
      registerToastInBatch('toast-b');
      registerToastInBatch('toast-c');
      registerToastInBatch('toast-d');
      await Promise.resolve();
    });

    expect(SonnerToasterMock.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        visibleToasts: 3,
      })
    );

    const toasterNode = document.querySelector('[data-testid="sonner-toaster-mock"]');
    expect(toasterNode).not.toBeNull();

    await act(async () => {
      toasterNode?.dispatchEvent(new Event('mouseenter', { bubbles: true }));
      await Promise.resolve();
    });

    expect(SonnerToasterMock.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        visibleToasts: 99,
      })
    );
    expect(getToastBatchSnapshot().isPaused).toBe(true);

    await act(async () => {
      toasterNode?.dispatchEvent(new Event('mouseleave', { bubbles: true }));
      await Promise.resolve();
    });

    expect(SonnerToasterMock.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        visibleToasts: 3,
      })
    );
    expect(getToastBatchSnapshot().isPaused).toBe(false);
  });

  it('keeps expanded visibleToasts stable while a toast is dismissed from the middle of the batch', async () => {
    await act(async () => {
      root?.render(createElement(Toaster, { titleBarHeight: 56 }));
      await Promise.resolve();
    });

    await act(async () => {
      registerToastInBatch('toast-a');
      registerToastInBatch('toast-b');
      registerToastInBatch('toast-c');
      registerToastInBatch('toast-d');
      registerToastInBatch('toast-e');
      await Promise.resolve();
    });

    const toasterNode = document.querySelector('[data-testid="sonner-toaster-mock"]');
    expect(toasterNode).not.toBeNull();

    await act(async () => {
      toasterNode?.dispatchEvent(new Event('mouseenter', { bubbles: true }));
      await Promise.resolve();
    });

    expect(SonnerToasterMock.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        visibleToasts: 99,
      })
    );

    await act(async () => {
      toast.dismiss('toast-c');
      await Promise.resolve();
    });

    expect(SonnerToasterMock.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        visibleToasts: 99,
      })
    );
  });

  it('reveals all notifications on keyboard focus and stays open until focus leaves', async () => {
    await act(async () => {
      root?.render(createElement(Toaster, { titleBarHeight: 56 }));
      await Promise.resolve();
    });

    await act(async () => {
      registerToastInBatch('toast-a');
      registerToastInBatch('toast-b');
      registerToastInBatch('toast-c');
      registerToastInBatch('toast-d');
      await Promise.resolve();
    });

    const toasterNode = document.querySelector('[data-testid="sonner-toaster-mock"]');
    expect(toasterNode).not.toBeNull();

    await act(async () => {
      toasterNode?.dispatchEvent(new Event('focusin', { bubbles: true }));
      await Promise.resolve();
    });

    expect(SonnerToasterMock.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        visibleToasts: 99,
      })
    );
    expect(getToastBatchSnapshot().isPaused).toBe(true);

    await act(async () => {
      toasterNode?.dispatchEvent(new Event('mouseleave', { bubbles: true }));
      await Promise.resolve();
    });

    expect(SonnerToasterMock.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ visibleToasts: 99 }));
    expect(getToastBatchSnapshot().isPaused).toBe(true);

    await act(async () => {
      toasterNode?.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }));
      await Promise.resolve();
    });

    expect(SonnerToasterMock.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        visibleToasts: 3,
      })
    );
    expect(getToastBatchSnapshot().isPaused).toBe(false);
  });

  it('retains notifications until the renderer mounts without starting their expiry timer', async () => {
    releaseRenderer?.();
    const action = mock(() => undefined);
    const id = notify.actionRequired('Review pending', {
      notificationKey: 'pending-review',
      actions: [{ label: 'Review', onClick: action }],
    });
    expect(id).toBe('pending-review');
    expect(sonnerToastMock.custom).not.toHaveBeenCalled();
    expect(getToastBatchSnapshot().activeToastIds).toHaveLength(0);
    expect(useNotificationCenterStore.getState().items[0]?.sessionActions?.[0]?.onClick).toBe(action);
    await act(async () => { root?.render(createElement(Toaster, { titleBarHeight: 56 })); });
    expect(sonnerToastMock.custom).toHaveBeenCalledTimes(1);
    expect(getToastBatchSnapshot().activeToastIds).toEqual(['pending-review']);
  });

  it('does not replay a pending notification after its action succeeds', async () => {
    releaseRenderer?.();
    notify.actionRequired('Pending action', {
      notificationKey: 'pending-action',
      actions: [{ label: 'Resolve', onClick: () => undefined }],
    });
    await expect(__testables.executeRegisteredNotificationAction('pending-action', 0)).resolves.toBe(true);
    await act(async () => { root?.render(createElement(Toaster, { titleBarHeight: 56 })); });
    expect(sonnerToastMock.custom).not.toHaveBeenCalled();
    expect(getToastBatchSnapshot().activeToastIds).toHaveLength(0);
  });

  it('stores tracked info, warning, and error toasts in the notification center', () => {
    toast.info('Info title', { description: 'More details' });
    toast.warning('Warning title');
    toast.error('Error title', { description: 'Needs attention' });

    const items = useNotificationCenterStore.getState().items;
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ level: 'error', title: 'Error title' });
    expect(items[1]).toMatchObject({ level: 'warning', title: 'Warning title' });
    expect(items[2]).toMatchObject({ level: 'info', title: 'Info title', description: 'More details' });
    expect(sonnerToastMock.info).toHaveBeenCalledTimes(1);
    expect(sonnerToastMock.warning).toHaveBeenCalledTimes(1);
    expect(sonnerToastMock.error).toHaveBeenCalledTimes(1);
    expect(sonnerToastMock.info).toHaveBeenCalledWith(
      'Info title',
      expect.objectContaining({
        duration: Infinity,
        onDismiss: expect.any(Function),
      })
    );
    expect(getToastBatchSnapshot().activeToastIds).toHaveLength(3);
    expect(sonnerToastMock.custom).not.toHaveBeenCalled();
  });

  it('renders notify informational helpers through the shared template path', () => {
    notify.info('Info title', { description: 'More details' });
    notify.success('Success title');
    notify.warning('Warning title');
    notify.error('Error title', { description: 'Needs attention' });

    expect(sonnerToastMock.custom).toHaveBeenCalledTimes(4);
    expect(sonnerToastMock.info).not.toHaveBeenCalled();
    expect(sonnerToastMock.success).not.toHaveBeenCalled();
    expect(sonnerToastMock.warning).not.toHaveBeenCalled();
    expect(sonnerToastMock.error).not.toHaveBeenCalled();

    const infoMarkup = renderCustomToastAt(0);
    const errorMarkup = renderCustomToastAt(-1);
    expect(infoMarkup).toContain('data-notification-surface="true"');
    expect(infoMarkup).toContain('Dismiss notification');
    expect(infoMarkup).toContain('Info title');
    expect(errorMarkup).toContain('Error title');
    expect(errorMarkup).toContain('Needs attention');

    expect(useNotificationCenterStore.getState().items).toEqual([
      expect.objectContaining({
        level: 'error',
        variant: 'informational',
        title: 'Error title',
      }),
      expect.objectContaining({
        level: 'warning',
        variant: 'informational',
        title: 'Warning title',
      }),
      expect.objectContaining({
        level: 'info',
        variant: 'informational',
        title: 'Info title',
        description: 'More details',
      }),
    ]);
  });

  it('does not pass Sonner description chrome into custom template toasts', () => {
    notify.info('Info title', {
      description: 'More details',
      closeButton: true,
    });
    toast.warning('Base branch missing', {
      description: 'Choose what to do next.',
      closeButton: true,
      actions: [
        {
          label: 'Create',
          onClick: () => undefined,
        },
      ],
    });

    expect(sonnerToastMock.custom).toHaveBeenCalledTimes(2);
    const informationalOptions = sonnerToastMock.custom.mock.calls[0]?.[1] as
      | Record<string, unknown>
      | undefined;
    const actionableOptions = sonnerToastMock.custom.mock.calls[1]?.[1] as
      | Record<string, unknown>
      | undefined;

    expect(informationalOptions?.description).toBeUndefined();
    expect(informationalOptions?.closeButton).toBeUndefined();
    expect(informationalOptions?.duration).toBe(Infinity);
    expect(typeof informationalOptions?.onDismiss).toBe('function');
    expect(actionableOptions?.description).toBeUndefined();
    expect(actionableOptions?.closeButton).toBeUndefined();
    expect(actionableOptions?.duration).toBe(Infinity);
    expect(typeof actionableOptions?.onDismiss).toBe('function');
  });

  it('renders actionable notifications through the shared custom toast path', () => {
    toast.warning('Base branch missing', {
      description: 'Choose what to do next.',
      actions: [
        {
          label: 'Create',
          onClick: () => undefined,
        },
        {
          label: 'Settings',
          variant: 'secondary',
          onClick: () => undefined,
        },
      ],
    });

    expect(sonnerToastMock.warning).not.toHaveBeenCalled();
    expect(sonnerToastMock.custom).toHaveBeenCalledTimes(1);

    const markup = renderCustomToastAt();
    expect(markup).toContain('Base branch missing');
    expect(markup).toContain('Choose what to do next.');
    expect(markup).toContain('Create');
    expect(markup).toContain('Settings');

    expect(useNotificationCenterStore.getState().items).toHaveLength(1);
    expect(useNotificationCenterStore.getState().items[0]).toMatchObject({
      level: 'warning',
      variant: 'actionable',
      title: 'Base branch missing',
      description: 'Choose what to do next.',
      sessionToastId: expect.any(String),
      sessionActions: [
        expect.objectContaining({
          label: 'Create',
          variant: 'primary',
          dismissOnSuccess: true,
          onClick: expect.any(Function),
        }),
        expect.objectContaining({
          label: 'Settings',
          variant: 'secondary',
          dismissOnSuccess: true,
          onClick: expect.any(Function),
        }),
      ],
    });
  });

  it('renders notify actionable helpers through the shared action template path', () => {
    notify.actionRequired('Base branch missing', {
      tone: 'warning',
      description: 'Choose what to do next.',
      category: 'task_attention_required',
      actions: [
        {
          label: 'Create',
          onClick: () => undefined,
        },
        {
          label: 'Settings',
          variant: 'secondary',
          onClick: () => undefined,
        },
      ],
    });

    expect(sonnerToastMock.custom).toHaveBeenCalledTimes(1);
    expect(sonnerToastMock.warning).not.toHaveBeenCalled();

    const markup = renderCustomToastAt();
    expect(markup).toContain('Base branch missing');
    expect(markup).toContain('Dismiss notification');
    expect(markup).toContain('Create');
    expect(markup).toContain('Settings');

    expect(useNotificationCenterStore.getState().items[0]).toMatchObject({
      level: 'warning',
      variant: 'actionable',
      category: 'task_attention_required',
      title: 'Base branch missing',
      sessionActions: [
        expect.objectContaining({
          label: 'Create',
          variant: 'primary',
          dismissOnSuccess: true,
        }),
        expect.objectContaining({
          label: 'Settings',
          variant: 'secondary',
          dismissOnSuccess: true,
        }),
      ],
    });
    expect(getToastBatchSnapshot().activeToastIds).toHaveLength(1);
    expect(maybeSendDesktopNotificationMock).toHaveBeenCalledWith({
      title: 'Base branch missing',
      body: 'Choose what to do next.',
      notificationKey: expect.any(String),
    }, expect.any(AbortSignal));
  });

  it('hides only the dismiss button on actionable notifications when closeButton is false', () => {
    notify.actionRequired('Review pending', {
      category: 'task_attention_required',
      closeButton: false,
      actions: [{ label: 'Open review', onClick: () => undefined }],
    });

    const markup = renderCustomToastAt();
    expect(markup).toContain('Open review');
    expect(markup).not.toContain('Dismiss notification');
  });

  it('can hide the custom dismiss button when closeButton is false', () => {
    notify.info('Hidden dismiss', {
      description: 'No dismiss affordance',
      closeButton: false,
    });

    const markup = renderCustomToastAt();
    expect(markup).not.toContain('Dismiss notification');
  });

  it('clamps actionable notifications to at most two buttons', () => {
    toast.info('Too many actions', {
      actions: [
        { label: 'First', onClick: () => undefined },
        { label: 'Second', onClick: () => undefined },
        { label: 'Third', onClick: () => undefined },
      ],
    });

    const markup = renderCustomToastAt();
    expect(markup).toContain('First');
    expect(markup).toContain('Second');
    expect(markup).not.toContain('Third');
  });

  it('upserts tracked notifications when the same notificationKey is reused', () => {
    toast.info('First title', {
      description: 'Initial description',
      notificationKey: 'task:missing-branch',
    });
    toast.info('Updated title', {
      description: 'Updated description',
      notificationKey: 'task:missing-branch',
    });

    expect(useNotificationCenterStore.getState().items).toEqual([
      expect.objectContaining({
        id: 'task:missing-branch',
        level: 'info',
        title: 'Updated title',
        description: 'Updated description',
      }),
    ]);
    expect(sonnerToastMock.info).toHaveBeenNthCalledWith(
      1,
      'First title',
      expect.objectContaining({ id: 'task:missing-branch' })
    );
    expect(sonnerToastMock.info).toHaveBeenNthCalledWith(
      2,
      'Updated title',
      expect.objectContaining({ id: 'task:missing-branch' })
    );
  });

  it('does not store success toasts in the notification center', () => {
    toast.success('Success title');

    expect(useNotificationCenterStore.getState().items).toEqual([]);
    expect(sonnerToastMock.success).toHaveBeenCalledTimes(1);
  });

  it('maps desktop notification overrides from the notify payload', () => {
    notify.error('Fallback title', {
      description: 'Fallback body',
      category: 'git_sync_attention_required',
      desktopTitle: 'Desktop title',
      desktopBody: 'Desktop body',
      notificationKey: 'macro:failed:1',
    });

    expect(maybeSendDesktopNotificationMock).toHaveBeenCalledWith({
      title: 'Desktop title',
      body: 'Desktop body',
      notificationKey: 'macro:failed:1',
    }, expect.any(AbortSignal));
  });

  it('routes categorized notifications to the desktop channel only', () => {
    useAppStore.setState({ inAppNotificationsEnabled: false });

    const result = toast.success('Commands completed', {
      description: '3 repositories executed successfully.',
      notificationKey: 'task:run:1',
      notification: {
        category: 'task_run_completed',
      },
    });

    expect(result).not.toBe('notifications-disabled');
    expect(sonnerToastMock.success).not.toHaveBeenCalled();
    expect(useNotificationCenterStore.getState().items).toEqual([]);
    expect(getToastBatchSnapshot().activeToastIds).toEqual([]);
    expect(maybeSendDesktopNotificationMock).toHaveBeenCalledWith({
      title: 'Commands completed',
      body: '3 repositories executed successfully.',
      notificationKey: 'task:run:1',
    }, expect.any(AbortSignal));
  });

  it('falls back after a failed desktop delivery and tracks the event', async () => {
    maybeSendDesktopNotificationMock.mockImplementation(async () => 'unavailable');
    useAppStore.setState({ notificationChannelModes: { ...defaultNotificationChannelModes, git_sync_attention_required: 'desktop' } });
    notify.error('Sync failed', { category: 'git_sync_attention_required', notificationKey: 'sync:failure' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sonnerToastMock.custom).toHaveBeenCalledTimes(1);
    expect(useNotificationCenterStore.getState().items).toEqual([expect.objectContaining({ id: 'sync:failure', title: 'Sync failed' })]);
  });

  it('keeps desktop-only delivery and its fallback active when the center opens', async () => {
    await act(async () => {
      root?.render(createElement(Toaster, { titleBarHeight: 56 }));
    });
    let complete!: (result: 'unavailable') => void;
    const delivery = new Promise<'unavailable'>((resolve) => { complete = resolve; });
    maybeSendDesktopNotificationMock.mockImplementation(() => delivery);
    notify.info('Run completed', { category: 'task_run_completed', notificationKey: 'run:completed' });

    useNotificationCenterStore.getState().setCenterOpen(true);
    expect(maybeSendDesktopNotificationMock.mock.calls[0]?.[1]?.aborted).toBe(false);
    expect(sonnerToastMock.custom).not.toHaveBeenCalled();
    expect(useNotificationCenterStore.getState().items).toEqual([]);

    await act(async () => {
      complete('unavailable');
      await delivery;
    });
    expect(sonnerToastMock.custom).toHaveBeenCalledTimes(1);
    expect(useNotificationCenterStore.getState().items).toEqual([
      expect.objectContaining({ id: 'run:completed', readAt: expect.any(String) }),
    ]);
  });

  it('does not fall back for a deduplicated desktop delivery', async () => {
    maybeSendDesktopNotificationMock.mockImplementation(async () => 'duplicate');
    notify.info('Already delivered', { category: 'task_run_completed', notificationKey: 'run:duplicate' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sonnerToastMock.custom).not.toHaveBeenCalled();
    expect(useNotificationCenterStore.getState().items).toEqual([]);
  });

  it('keeps actionable desktop-only events in the center and resolves pending delivery', async () => {
    let complete!: (result: 'unavailable') => void;
    maybeSendDesktopNotificationMock.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    useAppStore.setState({ notificationChannelModes: { ...defaultNotificationChannelModes, task_attention_required: 'desktop' } });
    notify.actionRequired('Attention', { category: 'task_attention_required', notificationKey: 'run:attention', actions: [{ label: 'Open', onClick: () => undefined }] });
    expect(useNotificationCenterStore.getState().items).toEqual([expect.objectContaining({ id: 'run:attention', variant: 'actionable' })]);
    notify.resolve('run:attention');
    expect(maybeSendDesktopNotificationMock.mock.calls[0]?.[1]?.aborted).toBe(true);
    complete('unavailable');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useNotificationCenterStore.getState().items).toEqual([]);
    expect(sonnerToastMock.custom).not.toHaveBeenCalled();
    expect(sonnerToastMock.dismiss).toHaveBeenCalledWith('run:attention');
  });

  it('resolves a queued in-app delivery while dismiss preserves history', () => {
    releaseRenderer?.();
    releaseRenderer = undefined;
    notify.info('Queued', { notificationKey: 'queued' });
    notify.dismiss('queued');
    expect(useNotificationCenterStore.getState().items).toHaveLength(1);
    notify.resolve('queued');
    expect(useNotificationCenterStore.getState().items).toEqual([]);
  });

  it('falls back to an in-app toast when desktop notifications are unavailable', () => {
    desktopNotificationRuntimeSupported = false;

    toast.success('Commands completed', {
      notification: {
        category: 'task_run_completed',
      },
    });

    expect(sonnerToastMock.success).toHaveBeenCalledTimes(1);
    expect(maybeSendDesktopNotificationMock).not.toHaveBeenCalled();
  });

  it('keeps a persisted desktop-only category visible as a toast when desktop permission is denied', () => {
    desktopNotificationStatus = 'denied';

    toast.success('Commands completed', {
      notification: {
        category: 'task_run_completed',
      },
    });

    expect(sonnerToastMock.success).toHaveBeenCalledTimes(1);
    expect(maybeSendDesktopNotificationMock).not.toHaveBeenCalled();
  });

  it('routes categorized notifications to the toast channel only', () => {
    useAppStore.setState({
      notificationChannelModes: {
        ...defaultNotificationChannelModes,
        task_completed: 'toast',
      },
    });

    toast.success('Task finished', {
      notification: {
        category: 'task_completed',
      },
    });

    expect(sonnerToastMock.success).toHaveBeenCalledTimes(1);
    expect(maybeSendDesktopNotificationMock).not.toHaveBeenCalled();
  });

  it('routes categorized notifications to both channels', () => {
    toast.error('Metadata sync failed', {
      description: 'Resolve the conflict before retrying.',
      notificationKey: 'macro:failed:1',
      notification: {
        category: 'git_sync_attention_required',
      },
    });

    expect(sonnerToastMock.error).toHaveBeenCalledTimes(1);
    expect(useNotificationCenterStore.getState().items[0]).toMatchObject({
      level: 'error',
      title: 'Metadata sync failed',
    });
    expect(maybeSendDesktopNotificationMock).toHaveBeenCalledWith({
      title: 'Metadata sync failed',
      body: 'Resolve the conflict before retrying.',
      notificationKey: 'macro:failed:1',
    }, expect.any(AbortSignal));
  });

  it('dismisses all visible toasts when the notification center opens', async () => {
    await act(async () => {
      root?.render(createElement(Toaster, { titleBarHeight: 56 }));
      await Promise.resolve();
    });

    await act(async () => {
      notify.info('Visible info', {
        description: 'Tracked in center',
      });
      notify.warning('Visible warning', {
        description: 'Also visible',
      });
    });

    expect(getToastBatchSnapshot().activeToastIds).toHaveLength(2);

    await act(async () => {
      useNotificationCenterStore.getState().setCenterOpen(true);
    });

    expect(sonnerToastMock.dismiss).toHaveBeenCalledWith();
    expect(getToastBatchSnapshot().activeToastIds).toEqual([]);
    expect(useNotificationCenterStore.getState().isCenterOpen).toBe(true);
  });

  it('allows categorized toast delivery even when uncategorized in-app notifications are disabled', () => {
    useAppStore.setState({ inAppNotificationsEnabled: false });

    toast.warning('Missing base branch', {
      notification: {
        category: 'task_attention_required',
      },
    });

    expect(sonnerToastMock.warning).toHaveBeenCalledTimes(1);
    expect(maybeSendDesktopNotificationMock).toHaveBeenCalledTimes(1);
  });

  it('returns disabled when a categorized notification mode is off', () => {
    useAppStore.setState({
      notificationChannelModes: {
        ...defaultNotificationChannelModes,
        git_sync_completed: 'off',
      },
    });

    expect(
      toast.success('Code pull complete', {
        notification: {
          category: 'git_sync_completed',
        },
      })
    ).toBe('notifications-disabled');

    expect(sonnerToastMock.success).not.toHaveBeenCalled();
    expect(maybeSendDesktopNotificationMock).not.toHaveBeenCalled();
  });

  it('respects desktop-only mode for attention notifications', () => {
    useAppStore.setState({
      notificationChannelModes: {
        ...defaultNotificationChannelModes,
        task_attention_required: 'desktop',
      },
    });

    toast.warning('Missing base branch', {
      description: 'Choose what to do next.',
      notification: {
        category: 'task_attention_required',
      },
    });

    expect(sonnerToastMock.warning).not.toHaveBeenCalled();
    expect(maybeSendDesktopNotificationMock).toHaveBeenCalledWith({
      title: 'Missing base branch',
      body: 'Choose what to do next.',
      notificationKey: expect.any(String),
    }, expect.any(AbortSignal));
  });

  it('blocks visible toasts and history when in-app notifications are disabled', () => {
    useAppStore.setState({ inAppNotificationsEnabled: false });

    expect(toast.info('Muted info')).toBe('notifications-disabled');
    expect(toast.success('Muted success')).toBe('notifications-disabled');
    expect(useNotificationCenterStore.getState().items).toEqual([]);
    expect(sonnerToastMock.info).not.toHaveBeenCalled();
    expect(sonnerToastMock.success).not.toHaveBeenCalled();
  });

  it('keeps tracked non-text payloads visible without persisting them', () => {
    toast.error({ type: 'jsx-like' } as never, {
      description: { type: 'jsx-like' } as never,
    });

    expect(useNotificationCenterStore.getState().items).toEqual([]);
    expect(sonnerToastMock.error).toHaveBeenCalledTimes(1);
  });

  it('keeps helper extraction strict to string-only payloads', () => {
    expect(__testables.toTrackableToastContent('Track me', { description: 'Plain text' })).toEqual({
      title: 'Track me',
      description: 'Plain text',
    });
    expect(__testables.toTrackableToastContent({ type: 'node' } as never)).toBeNull();
    expect(__testables.toTrackableToastContent('Track me', { description: { type: 'node' } as never })).toBeNull();
  });

  it('dismisses an actionable toast after a successful action by default', async () => {
    const onClick = mock(async () => undefined);
    const [action] = __testables.normalizeNotificationActions([
      {
        label: 'Create',
        onClick,
      },
    ]);

    await expect(__testables.executeNotificationAction(action, 'toast-1')).resolves.toBe(true);

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(sonnerToastMock.dismiss).toHaveBeenCalledWith('toast-1');
  });

  it('executes registered actionable center actions with shared loading state and removal on success', async () => {
    const onClick = mock(async () => undefined);
    useNotificationCenterStore.setState({
      items: [
        {
          id: 'center-action',
          level: 'warning',
          variant: 'actionable',
          title: 'Needs attention',
          createdAt: '2026-04-12T10:00:00.000Z',
          readAt: null,
          sessionToastId: 'toast-center-action',
          sessionActions: [
            {
              label: 'Create',
              variant: 'primary',
              dismissOnSuccess: true,
              onClick,
            },
          ],
        },
      ],
      isCenterOpen: false,
    });

    const executionPromise = __testables.executeRegisteredNotificationAction(
      'center-action',
      0
    );

    expect(
      useNotificationCenterStore.getState().items[0]?.pendingActionIndex
    ).toBe(0);

    await expect(executionPromise).resolves.toBe(true);

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(sonnerToastMock.dismiss).toHaveBeenCalledWith('toast-center-action');
    expect(useNotificationCenterStore.getState().items).toEqual([]);
  });

  it('keeps registered actionable center entries when dismissOnSuccess is false', async () => {
    const onClick = mock(async () => undefined);
    useNotificationCenterStore.setState({
      items: [
        {
          id: 'center-keep-open',
          level: 'warning',
          variant: 'actionable',
          title: 'Needs attention',
          createdAt: '2026-04-12T10:00:00.000Z',
          readAt: null,
          sessionActions: [
            {
              label: 'Review',
              variant: 'secondary',
              dismissOnSuccess: false,
              onClick,
            },
          ],
        },
      ],
      isCenterOpen: false,
    });

    await expect(
      __testables.executeRegisteredNotificationAction('center-keep-open', 0)
    ).resolves.toBe(true);

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(sonnerToastMock.dismiss).not.toHaveBeenCalled();
    expect(useNotificationCenterStore.getState().items[0]).toMatchObject({
      id: 'center-keep-open',
      sessionActions: [
        expect.objectContaining({
          label: 'Review',
          dismissOnSuccess: false,
        }),
      ],
    });
    expect(useNotificationCenterStore.getState().items[0]?.pendingActionIndex).toBeUndefined();
  });

  it('restores and executes a persisted navigation button without replaying session mutations', async () => {
    const navigate = mock(async (_navigation: unknown) => undefined);
    const releaseNavigation = installNotificationNavigation(navigate);
    const mutation = mock(() => undefined);
    notify.actionRequired('Question waiting', {
      category: 'task_attention_required', notificationKey: 'persisted-workflow',
      actions: [{ label: 'Open', onClick: mutation }],
      workflowNavigation: { kind: 'conversation', requestKind: 'questionnaire', conversationId: 'conversation-current' },
    });
    const item = useNotificationCenterStore.getState().items.find((candidate) => candidate.id === 'persisted-workflow')!;
    expect(item.workflowNavigation).toEqual({ kind: 'conversation', requestKind: 'questionnaire', conversationId: 'conversation-current' });
    const { sessionActions: _actions, sessionToastId: _toast, ...persisted } = item;
    useNotificationCenterStore.setState({ items: [JSON.parse(JSON.stringify(persisted))] });
    await expect(__testables.executeRegisteredNotificationAction('persisted-workflow', 0)).resolves.toBe(true);
    releaseNavigation();
    expect(navigate).toHaveBeenCalledWith({ kind: 'conversation', requestKind: 'questionnaire', conversationId: 'conversation-current' });
    expect(mutation).not.toHaveBeenCalled();
    expect(useNotificationCenterStore.getState().items).toEqual([]);
  });

  it('retains a pending run request after navigation until explicitly resolved', async () => {
    const navigate = mock(async (_navigation: unknown) => undefined);
    const releaseNavigation = installNotificationNavigation(navigate);
    const navigation = { kind: 'run' as const, runKey: 'run-1', requestId: 'request-1' };
    notify.actionRequired('Approval required', {
      category: 'task_attention_required', notificationKey: 'run-request',
      actions: [{ label: 'Open', onClick: () => undefined }], workflowNavigation: navigation,
    });
    await expect(__testables.executeRegisteredNotificationAction('run-request', 0)).resolves.toBe(true);
    expect(navigate).toHaveBeenCalledWith(navigation);
    expect(useNotificationCenterStore.getState().items).toEqual([expect.objectContaining({ id: 'run-request' })]);
    notify.resolve('run-request');
    expect(useNotificationCenterStore.getState().items).toEqual([]);
    releaseNavigation();
  });

  it('keeps the toast open when dismissOnSuccess is false', async () => {
    const [action] = __testables.normalizeNotificationActions([
      {
        label: 'Keep open',
        dismissOnSuccess: false,
        onClick: async () => undefined,
      },
    ]);

    await expect(__testables.executeNotificationAction(action, 'toast-1')).resolves.toBe(true);

    expect(sonnerToastMock.dismiss).not.toHaveBeenCalled();
  });

  it('shows a standard error toast when an actionable callback fails', async () => {
    const [action] = __testables.normalizeNotificationActions([
      {
        label: 'Fail',
        onClick: async () => {
          throw new Error('Action failed');
        },
      },
    ]);

    await expect(__testables.executeNotificationAction(action, 'toast-1')).resolves.toBe(false);

    expect(sonnerToastMock.custom).toHaveBeenCalledTimes(1);
    expect(renderCustomToastAt()).toContain('Action failed');
    expect(useNotificationCenterStore.getState().items[0]).toMatchObject({
      level: 'error',
      variant: 'informational',
      title: 'Action failed',
    });
  });

  it('renders actionable buttons as disabled while an action is pending', () => {
    const actions = __testables.normalizeNotificationActions([
      {
        label: 'Create',
        onClick: () => undefined,
      },
      {
        label: 'Settings',
        variant: 'secondary',
        onClick: () => undefined,
      },
    ]);

    const markup = renderToStaticMarkup(
      __testables.ActionableNotificationToastBody({
        tone: 'warning',
        title: 'Base branch missing',
        description: 'Choose what to do next.',
        actions,
        pendingActionIndex: 0,
        onActionClick: () => undefined,
      }) as never
    );

    expect(markup.match(/disabled=""/g)?.length).toBe(2);
    expect(markup).toContain('animate-spin');
  });
});
