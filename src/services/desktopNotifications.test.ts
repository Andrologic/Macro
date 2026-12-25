import { beforeEach, describe, expect, it, mock } from 'bun:test';

type DesktopNotificationPermission = 'default' | 'denied' | 'granted';
type FocusChangedListener = ((event: { payload: boolean }) => void) | null;

interface ListenerTarget {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  emit: (type: string) => void;
}

const createListenerTarget = (): ListenerTarget => {
  const listeners = new Map<string, Set<() => void>>();

  return {
    addEventListener: (type, listener) => {
      const bucket = listeners.get(type) ?? new Set<() => void>();
      bucket.add(listener);
      listeners.set(type, bucket);
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener);
    },
    emit: (type) => {
      listeners.get(type)?.forEach((listener) => listener());
    },
  };
};

const isPermissionGrantedMock = mock(async () => true);
const requestPermissionMock = mock(async (): Promise<DesktopNotificationPermission> => 'granted');
const sendNotificationMock = mock((_payload?: unknown) => undefined);
let tauriRuntime = true;
let focusChangedListener: FocusChangedListener = null;

mock.module('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: isPermissionGrantedMock,
  requestPermission: requestPermissionMock,
  sendNotification: sendNotificationMock,
}));

mock.module('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onFocusChanged: async (listener: NonNullable<FocusChangedListener>) => {
      focusChangedListener = listener;
      return () => {
        focusChangedListener = null;
      };
    },
  }),
}));

mock.module('../utils/isTauriEnvironment', () => ({
  isTauriEnvironment: () => tauriRuntime,
}));

const desktopNotifications = await import('./desktopNotifications');

let windowTarget: ListenerTarget;
let documentTarget: ListenerTarget;
let documentHidden = false;
let documentFocused = true;

const installDomStubs = (platform: string): void => {
  windowTarget = createListenerTarget();
  documentTarget = createListenerTarget();

  const windowStub = {
    addEventListener: windowTarget.addEventListener,
    removeEventListener: windowTarget.removeEventListener,
    location: { protocol: tauriRuntime ? 'tauri:' : 'https:' },
  };

  const documentStub = {
    addEventListener: documentTarget.addEventListener,
    removeEventListener: documentTarget.removeEventListener,
    get hidden() {
      return documentHidden;
    },
    hasFocus: () => documentFocused,
  };

  Object.defineProperty(globalThis, 'window', {
    value: windowStub,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: documentStub,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      platform,
      userAgent: platform,
    },
    configurable: true,
  });
};

describe('desktopNotifications service', () => {
  beforeEach(() => {
    tauriRuntime = true;
    focusChangedListener = null;
    documentHidden = false;
    documentFocused = true;
    installDomStubs('Win32');
    desktopNotifications.__testables.reset();

    isPermissionGrantedMock.mockReset();
    isPermissionGrantedMock.mockImplementation(async () => true);
    requestPermissionMock.mockReset();
    requestPermissionMock.mockImplementation(async () => 'granted');
    sendNotificationMock.mockReset();
    sendNotificationMock.mockImplementation((_payload?: unknown) => undefined);
  });

  it('tracks browser blur and visibility even when desktop notifications are unsupported', async () => {
    tauriRuntime = false;
    installDomStubs('Linux');
    await desktopNotifications.initializeDesktopNotifications();
    expect(desktopNotifications.isAppForeground()).toBe(true);
    windowTarget.emit('blur');
    expect(desktopNotifications.isAppForeground()).toBe(false);
    windowTarget.emit('focus');
    documentHidden = true;
    documentTarget.emit('visibilitychange');
    expect(desktopNotifications.isAppForeground()).toBe(false);
    documentHidden = false;
    documentTarget.emit('visibilitychange');
    expect(desktopNotifications.isAppForeground()).toBe(true);
  });

  it('does not send a desktop notification while the app is foregrounded', async () => {
    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Foreground alert',
      })
    ).resolves.toBe(false);

    expect(sendNotificationMock).not.toHaveBeenCalled();
  });

  it('sends when the app is in the background', async () => {
    await desktopNotifications.initializeDesktopNotifications();
    documentFocused = false;
    windowTarget.emit('blur');

    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Background alert',
        body: 'Important update',
        notificationKey: 'background:test',
      })
    ).resolves.toBe(true);

    expect(sendNotificationMock).toHaveBeenCalledWith({
      title: 'Background alert',
      body: 'Important update',
    });
  });

  it('does nothing on unsupported platforms', async () => {
    installDomStubs('Linux x86_64');

    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Unsupported runtime',
      })
    ).resolves.toBe(false);

    expect(sendNotificationMock).not.toHaveBeenCalled();
    expect(desktopNotifications.getDesktopNotificationStatus()).toBe('unsupported');
  });

  it('requests permission once and stops retrying after a denial', async () => {
    isPermissionGrantedMock.mockImplementation(async () => false);
    requestPermissionMock.mockImplementation(async () => 'denied');

    await desktopNotifications.initializeDesktopNotifications();
    documentFocused = false;
    windowTarget.emit('blur');

    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Permission prompt',
        notificationKey: 'permission:test',
      })
    ).resolves.toBe(false);
    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Permission prompt retry',
        notificationKey: 'permission:test',
      })
    ).resolves.toBe(false);

    expect(requestPermissionMock).toHaveBeenCalledTimes(1);
    expect(sendNotificationMock).not.toHaveBeenCalled();
    expect(desktopNotifications.getDesktopNotificationStatus()).toBe('denied');
  });

  it('re-reads a denied permission on focus and sends after it is allowed in system settings', async () => {
    isPermissionGrantedMock.mockImplementation(async () => false);
    requestPermissionMock.mockImplementation(async () => 'denied');
    await expect(desktopNotifications.sendDesktopNotificationPreview({ title: 'Denied preview' })).resolves.toBe(false);
    windowTarget.emit('blur');
    isPermissionGrantedMock.mockImplementation(async () => true);
    const refreshed = new Promise<void>(resolve => {
      const stop = desktopNotifications.subscribeDesktopNotificationStatus(() => { stop(); resolve(); });
    });
    windowTarget.emit('focus');
    await refreshed;
    expect(desktopNotifications.getDesktopNotificationStatus()).toBe('granted');
    await expect(desktopNotifications.sendDesktopNotificationPreview({ title: 'Granted preview' })).resolves.toBe(true);
    expect(requestPermissionMock).toHaveBeenCalledTimes(1);
    expect(sendNotificationMock).toHaveBeenCalledWith({ title: 'Granted preview' });
  });

  it('deduplicates repeated notification keys while the app stays in the background', async () => {
    await desktopNotifications.initializeDesktopNotifications();
    documentFocused = false;
    windowTarget.emit('blur');

    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Deduped alert',
        notificationKey: 'task:123',
      })
    ).resolves.toBe(true);
    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Deduped alert',
        notificationKey: 'task:123',
      })
    ).resolves.toBe(false);

    documentFocused = true;
    windowTarget.emit('focus');
    documentFocused = false;
    windowTarget.emit('blur');

    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Deduped alert',
        notificationKey: 'task:123',
      })
    ).resolves.toBe(true);

    expect(sendNotificationMock).toHaveBeenCalledTimes(2);
  });

  it('distinguishes a duplicate from an unavailable delivery', async () => {
    await expect(desktopNotifications.deliverDesktopNotification({ title: 'Foreground' })).resolves.toBe('unavailable');
    await desktopNotifications.initializeDesktopNotifications();
    windowTarget.emit('blur');
    const request = { title: 'Background', notificationKey: 'result-key' };
    await expect(desktopNotifications.deliverDesktopNotification(request)).resolves.toBe('sent');
    await expect(desktopNotifications.deliverDesktopNotification(request)).resolves.toBe('duplicate');
  });

  it('deduplicates notifications submitted before the first permission check resolves', async () => {
    documentFocused = false;
    documentHidden = true;
    await desktopNotifications.initializeDesktopNotifications();
    const request = { title: 'Ready', notificationKey: 'simultaneous' };
    const results = await Promise.all([
      desktopNotifications.maybeSendDesktopNotification(request),
      desktopNotifications.maybeSendDesktopNotification(request),
    ]);
    expect(results).toEqual([true, false]);
    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
  });

  it('drops a pending alert if the app came to the foreground while checking permission', async () => {
    await desktopNotifications.initializeDesktopNotifications();
    documentFocused = false;
    windowTarget.emit('blur');
    let grant!: (value: boolean) => void;
    isPermissionGrantedMock.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
    const notification = { title: 'Ready', notificationKey: 'foreground-race' };
    const pending = desktopNotifications.maybeSendDesktopNotification(notification);
    await Promise.resolve();
    documentFocused = true;
    windowTarget.emit('focus');
    documentFocused = false;
    windowTarget.emit('blur');
    grant(true);
    await expect(pending).resolves.toBe(false);
    expect(sendNotificationMock).not.toHaveBeenCalled();
    await expect(desktopNotifications.maybeSendDesktopNotification(notification)).resolves.toBe(true);
  });

  it('cancels a pending delivery and permits a later event with the same key', async () => {
    await desktopNotifications.initializeDesktopNotifications();
    windowTarget.emit('blur');
    let grant!: (value: boolean) => void;
    isPermissionGrantedMock.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
    const controller = new AbortController();
    const input = { title: 'Pending', notificationKey: 'cancelled-key' };
    const pending = desktopNotifications.deliverDesktopNotification(input, controller.signal);
    await Promise.resolve();
    controller.abort();
    desktopNotifications.cancelDesktopNotification('cancelled-key');
    grant(true);
    await expect(pending).resolves.toBe('duplicate');
    expect(sendNotificationMock).not.toHaveBeenCalled();
    await expect(desktopNotifications.deliverDesktopNotification(input)).resolves.toBe('sent');
  });

  it('uses the Tauri focus subscription when it reports a background transition', async () => {
    await desktopNotifications.initializeDesktopNotifications();
    focusChangedListener?.({ payload: false });

    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Focus subscription alert',
      })
    ).resolves.toBe(true);

    expect(sendNotificationMock).toHaveBeenCalledTimes(1);
  });

  it('sends macOS background notifications through the notification plugin', async () => {
    installDomStubs('MacIntel');
    await desktopNotifications.initializeDesktopNotifications();
    documentFocused = false;
    windowTarget.emit('blur');

    await expect(
      desktopNotifications.maybeSendDesktopNotification({
        title: 'Native macOS alert',
        body: 'Shown with a native command',
      })
    ).resolves.toBe(true);

    expect(sendNotificationMock).toHaveBeenCalledWith({
      title: 'Native macOS alert',
      body: 'Shown with a native command',
    });
  });

  it('allows debug previews while the app is foregrounded', async () => {
    await expect(
      desktopNotifications.sendDesktopNotificationPreview({
        title: 'Preview alert',
        body: 'Shown from debug tools',
        notificationKey: 'preview:test',
      })
    ).resolves.toBe(true);

    expect(sendNotificationMock).toHaveBeenCalledWith({
      title: 'Preview alert',
      body: 'Shown from debug tools',
    });
  });

  it('routes macOS debug previews through the notification plugin', async () => {
    installDomStubs('MacIntel');

    await expect(
      desktopNotifications.sendDesktopNotificationPreview({
        title: 'Preview alert',
        body: 'Shown from debug tools',
        notificationKey: 'preview:test',
      })
    ).resolves.toBe(true);

    expect(sendNotificationMock).toHaveBeenCalledWith({
      title: 'Preview alert',
      body: 'Shown from debug tools',
    });
  });

  it('does not deduplicate repeated debug preview keys', async () => {
    await expect(
      desktopNotifications.sendDesktopNotificationPreview({
        title: 'Preview alert',
        notificationKey: 'preview:test',
      })
    ).resolves.toBe(true);
    await expect(
      desktopNotifications.sendDesktopNotificationPreview({
        title: 'Preview alert',
        notificationKey: 'preview:test',
      })
    ).resolves.toBe(true);

    expect(sendNotificationMock).toHaveBeenCalledTimes(2);
  });

});
