import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from '@tauri-apps/plugin-notification';
import { isTauriEnvironment } from '../utils/isTauriEnvironment';

export type DesktopNotificationPermissionStatus =
  | 'unknown'
  | 'granted'
  | 'denied'
  | 'unsupported';

export interface DesktopNotificationInput {
  title: string;
  body?: string;
  notificationKey?: string | null;
}

interface DesktopNotificationDispatchOptions {
  ignoreForeground?: boolean;
  ignoreDeduplication?: boolean;
  signal?: AbortSignal;
}

export type DesktopNotificationDeliveryResult = 'sent' | 'duplicate' | 'unavailable';

type DesktopNotificationListener = () => void;

let status: DesktopNotificationPermissionStatus = 'unknown';
let initialized = false;
let initPromise: Promise<void> | null = null;
let permissionRequestPromise: Promise<boolean> | null = null;
let permissionRefreshPromise: Promise<boolean> | null = null;
let hasRequestedPermission = false;
let windowFocused = true;
let documentVisible = true;
const emittedKeysWhileBackgrounded = new Set<string>();
const inFlightNotificationKeys = new Map<string, { generation: number }>();
let backgroundGeneration = 0;
const listeners = new Set<DesktopNotificationListener>();
let cleanupCallbacks: Array<() => void> = [];

const normalizeDesktopNotificationKey = (value?: string | null): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const getPlatformHint = (): string => {
  if (typeof navigator === 'undefined') {
    return '';
  }

  const candidate =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent;

  return candidate.toLowerCase();
};

const isSupportedDesktopNotificationPlatform = (): boolean => {
  const platformHint = getPlatformHint();
  return platformHint.includes('win') || platformHint.includes('mac');
};

const isSupportedRuntime = (): boolean =>
  isTauriEnvironment() && isSupportedDesktopNotificationPlatform();

export const isDesktopNotificationRuntimeSupported = (): boolean => isSupportedRuntime();

const notifyListeners = (): void => {
  listeners.forEach((listener) => listener());
};

const setStatus = (nextStatus: DesktopNotificationPermissionStatus): void => {
  if (status === nextStatus) {
    return;
  }

  status = nextStatus;
  notifyListeners();
};

export const isAppForeground = (): boolean =>
  initialized || initPromise
    ? windowFocused && documentVisible
    : getInitialWindowFocusedState() && getInitialDocumentVisibleState();

const syncBackgroundDeduplication = (): void => {
  if (isAppForeground()) {
    backgroundGeneration++;
    emittedKeysWhileBackgrounded.clear();
  }
};

const setWindowFocused = (focused: boolean): void => {
  const regainedFocus = focused && !windowFocused;
  windowFocused = focused;
  syncBackgroundDeduplication();
  if (regainedFocus && initialized && isSupportedRuntime()) void refreshPermissionStatus();
};

const setDocumentVisible = (visible: boolean): void => {
  documentVisible = visible;
  syncBackgroundDeduplication();
};

const getInitialDocumentVisibleState = (): boolean =>
  typeof document === 'undefined' ? true : document.hidden !== true;

const getInitialWindowFocusedState = (): boolean =>
  typeof document === 'undefined' ? true : document.hasFocus();

const cleanupInitialization = (): void => {
  cleanupCallbacks.forEach((cleanup) => cleanup());
  cleanupCallbacks = [];
};

const refreshPermissionStatus = async (): Promise<boolean> => {
  if (!isSupportedRuntime()) {
    setStatus('unsupported');
    return false;
  }
  if (permissionRequestPromise) return permissionRequestPromise;
  if (permissionRefreshPromise) return permissionRefreshPromise;
  permissionRefreshPromise = (async () => {
    try {
      const granted = await isPermissionGranted();
      const denied = hasRequestedPermission || status === 'granted' || status === 'denied';
      setStatus(granted ? 'granted' : denied ? 'denied' : 'unknown');
      return granted;
    } catch (error) {
      console.warn('Failed to read desktop notification permission state:', error);
      return status === 'granted';
    }
  })().finally(() => { permissionRefreshPromise = null; });
  return permissionRefreshPromise;
};

const ensurePermissionGranted = async (): Promise<boolean> => {
  if (!isSupportedRuntime()) {
    setStatus('unsupported');
    return false;
  }

  if (await refreshPermissionStatus()) return true;

  if (permissionRequestPromise) {
    return permissionRequestPromise;
  }

  if (hasRequestedPermission || getDesktopNotificationStatus() === 'denied') {
    return false;
  }

  hasRequestedPermission = true;
  permissionRequestPromise = (async () => {
    try {
      const permission = await requestPermission();
      const granted = permission === 'granted';
      setStatus(granted ? 'granted' : 'denied');
      return granted;
    } catch (error) {
      console.warn('Failed to request desktop notification permission:', error);
      setStatus('unknown');
      return false;
    } finally {
      permissionRequestPromise = null;
    }
  })();

  return permissionRequestPromise;
};

const dispatchDesktopNotification = async (
  input: DesktopNotificationInput,
  options: DesktopNotificationDispatchOptions = {}
): Promise<DesktopNotificationDeliveryResult> => {
  if (options.signal?.aborted) return 'duplicate';
  if (!isSupportedRuntime()) {
    setStatus('unsupported');
    return 'unavailable';
  }

  if (!options.ignoreForeground && isAppForeground()) {
    return 'unavailable';
  }

  const generation = backgroundGeneration;
  const notificationKey = options.ignoreDeduplication ? null : normalizeDesktopNotificationKey(input.notificationKey);
  const attempt = { generation };
  if (notificationKey) {
    if (emittedKeysWhileBackgrounded.has(notificationKey) || inFlightNotificationKeys.get(notificationKey)?.generation === generation) return 'duplicate';
    inFlightNotificationKeys.set(notificationKey, attempt);
  }

  try {
    if (!await ensurePermissionGranted()) return 'unavailable';
    if (options.signal?.aborted) return 'duplicate';
    if (notificationKey && inFlightNotificationKeys.get(notificationKey) !== attempt) return 'duplicate';
    if (!options.ignoreForeground && (generation !== backgroundGeneration || isAppForeground())) return 'unavailable';
    const payload =
      input.body && input.body.trim().length > 0
        ? { title: input.title, body: input.body.trim() }
        : { title: input.title };
    await Promise.resolve(sendNotification(payload));

    if (notificationKey && generation === backgroundGeneration && !options.signal?.aborted && inFlightNotificationKeys.get(notificationKey) === attempt) {
      emittedKeysWhileBackgrounded.add(notificationKey);
    }
    return 'sent';
  } catch (error) {
    console.warn('Failed to send desktop notification:', error);
    return 'unavailable';
  } finally {
    if (notificationKey && inFlightNotificationKeys.get(notificationKey) === attempt) {
      inFlightNotificationKeys.delete(notificationKey);
    }
  }
};

export const initializeDesktopNotifications = async (): Promise<void> => {
  if (initialized) {
    return;
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    cleanupInitialization();
    emittedKeysWhileBackgrounded.clear();
    windowFocused = getInitialWindowFocusedState();
    documentVisible = getInitialDocumentVisibleState();

    if (typeof window !== 'undefined') {
      const handleWindowFocus = () => setWindowFocused(true);
      const handleWindowBlur = () => setWindowFocused(false);
      window.addEventListener('focus', handleWindowFocus);
      window.addEventListener('blur', handleWindowBlur);
      cleanupCallbacks.push(() => {
        window.removeEventListener('focus', handleWindowFocus);
        window.removeEventListener('blur', handleWindowBlur);
      });
    }

    if (typeof document !== 'undefined') {
      const handleVisibilityChange = () => setDocumentVisible(!document.hidden);
      document.addEventListener('visibilitychange', handleVisibilityChange);
      cleanupCallbacks.push(() =>
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      );
    }

    if (!isSupportedRuntime()) {
      setStatus('unsupported');
      initialized = true;
      return;
    }

    try {
      const unlistenFocusChanged = await getCurrentWindow().onFocusChanged(({ payload }) => {
        setWindowFocused(payload);
      });
      cleanupCallbacks.push(() => {
        void unlistenFocusChanged();
      });
    } catch (error) {
      console.warn('Failed to subscribe to Tauri focus changes:', error);
    }

    await refreshPermissionStatus();
    initialized = true;
  })().finally(() => {
    initPromise = null;
  });

  return initPromise;
};

export const subscribeDesktopNotificationStatus = (
  listener: DesktopNotificationListener
): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getDesktopNotificationStatus = (): DesktopNotificationPermissionStatus => status;

/** Asks the system once. The answer is then read from its settings. */
export const requestDesktopNotificationPermission = async (): Promise<boolean> => {
  await initializeDesktopNotifications();
  return ensurePermissionGranted();
};

/** Cancel an outstanding keyed attempt and allow a later event with that key. */
export const cancelDesktopNotification = (key: string): void => {
  const normalized = normalizeDesktopNotificationKey(key);
  if (!normalized) return;
  inFlightNotificationKeys.delete(normalized);
  emittedKeysWhileBackgrounded.delete(normalized);
};

export const deliverDesktopNotification = async (
  input: DesktopNotificationInput,
  signal?: AbortSignal,
): Promise<DesktopNotificationDeliveryResult> => {
  await initializeDesktopNotifications();
  return dispatchDesktopNotification(input, { signal });
};

export const maybeSendDesktopNotification = async (
  input: DesktopNotificationInput
): Promise<boolean> => {
  return (await deliverDesktopNotification(input)) === 'sent';
};

export const sendDesktopNotificationPreview = async (
  input: DesktopNotificationInput
): Promise<boolean> => {
  await initializeDesktopNotifications();
  return (await dispatchDesktopNotification(input, {
    ignoreForeground: true,
    ignoreDeduplication: true,
  })) === 'sent';
};

export const __testables = {
  isSupportedDesktopNotificationPlatform,
  isAppForeground,
  reset: () => {
    backgroundGeneration++;
    inFlightNotificationKeys.clear();
    cleanupInitialization();
    listeners.clear();
    status = 'unknown';
    initialized = false;
    initPromise = null;
    permissionRequestPromise = null;
    permissionRefreshPromise = null;
    hasRequestedPermission = false;
    windowFocused = true;
    documentVisible = true;
    emittedKeysWhileBackgrounded.clear();
  },
};
