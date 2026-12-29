import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RestartSafetySelectorInput } from '../services/restartSafety';

const closeNotificationMock = mock((_title: string, _options: { description?: string; actions: { onClick: () => void | Promise<void> }[] }) => undefined);
const startPilotMock = mock(async () => undefined);
let activeSyntheticWork = false;
let approveClose = false;
let loadPreferencesMock: ReturnType<typeof mock>;
let loadPersistedPreferenceMock: ReturnType<typeof mock>;
let savePreferenceMock: ReturnType<typeof mock>;
let showMainWindowMock: ReturnType<typeof mock>;
let windowAvailableMonitorBoundsMock: ReturnType<typeof mock>;
let appUpdateExitAfterCleanShutdownMock: ReturnType<typeof mock>;
let appExitCleanlyMock: ReturnType<typeof mock>;
let appShutdownActiveRunsMock: ReturnType<typeof mock>;
let appShutdownPrepareMock: ReturnType<typeof mock>;
let confirmCloseMock: ReturnType<typeof mock>;
let appInstallerCloseRespondMock: ReturnType<typeof mock>;
let installerClosePending: boolean;
let windowCurrentMonitorWorkAreaMock: ReturnType<typeof mock>;
let windowMaximizeMock: ReturnType<typeof mock>;
let windowIsMaximizedMock: ReturnType<typeof mock>;
let windowOuterPositionMock: ReturnType<typeof mock>;
let windowOuterSizeMock: ReturnType<typeof mock>;
let windowPrimaryMonitorWorkAreaMock: ReturnType<typeof mock>;
let windowScaleFactorMock: ReturnType<typeof mock>;
let windowSetBackgroundColorMock: ReturnType<typeof mock>;
let windowSetPositionMock: ReturnType<typeof mock>;
let windowSetSizeMock: ReturnType<typeof mock>;
let windowSetThemeMock: ReturnType<typeof mock>;
let windowOnCloseRequestedMock: ReturnType<typeof mock>;
let chromeState: {
  platform: 'macos' | 'windows' | 'linux' | 'web';
  isTauriWindow: boolean;
  showCustomWindowControls: boolean;
  disableCustomDoubleClickZoom: boolean;
  usesNativeMacosTitlebar: boolean;
};
let invocationOrder: string[];
let persistedPreferenceValues: Record<string, unknown>;
let preferenceValues: Record<string, unknown>;
let importCounter = 0;
let pageShuttingDown = false;
let closeRequestedListener: ((event: { preventDefault: () => void }) => void | Promise<void>) | null = null;
let movedListener: (() => void) | null = null;
let resizeRegistration: (() => Promise<() => void>) | null = null;
let moveRegistration: (() => Promise<() => void>) | null = null;
let resizedListener: (() => void) | null = null;

const registerWindowRestorationMocks = async () => {
  const safety = await import(`../services/restartSafety.ts?fixture=${importCounter + 1}`);
  mock.module('../services/restartSafety', () => ({
    ...safety,
    selectRestartSafetySnapshot: (input: RestartSafetySelectorInput) => safety.selectRestartSafetySnapshot({
      ...input,
      conversationRuntimeById: activeSyntheticWork ? { synthetic: { phase: 'streaming', sessionId: 'synthetic' } } : {},
    }),
  }));
  mock.module('@tauri-apps/plugin-dialog', () => ({ ask: (...args: unknown[]) => confirmCloseMock(...args) }));
  const actualPreferences = await import(
    `../services/preferences.ts?window-restoration-preferences-test=${importCounter + 1}`
  );
  const actualDesktopPlatform = await import(
    `../utils/desktopPlatform.ts?window-restoration-desktop-platform-test=${importCounter + 1}`
  );

  mock.module('../services/preferences', () => ({
    ...actualPreferences,
    loadPreferences: (...args: unknown[]) => loadPreferencesMock(...args),
    loadPersistedPreference: (...args: unknown[]) => loadPersistedPreferenceMock(...args),
    savePreference: (...args: unknown[]) => savePreferenceMock(...args),
  }));

  mock.module('../components/ui/toastService', () => ({ notify: { actionRequired: closeNotificationMock } }));
  closeNotificationMock.mockClear();
  mock.module('../services/tauriWindow', () => ({
    windowClose: async () => { await closeRequestedListener?.(createCloseRequestedEvent()); },
    isTauriEnvironment: () => true,
    showMainWindow: (...args: unknown[]) => showMainWindowMock(...args),
    windowAvailableMonitorBounds: (...args: unknown[]) => windowAvailableMonitorBoundsMock(...args),
    windowCurrentMonitorWorkArea: (...args: unknown[]) => windowCurrentMonitorWorkAreaMock(...args),
    windowIsMaximized: (...args: unknown[]) => windowIsMaximizedMock(...args),
    windowMaximize: (...args: unknown[]) => windowMaximizeMock(...args),
    windowOuterPosition: (...args: unknown[]) => windowOuterPositionMock(...args),
    windowOuterSize: (...args: unknown[]) => windowOuterSizeMock(...args),
    windowPrimaryMonitorWorkArea: (...args: unknown[]) => windowPrimaryMonitorWorkAreaMock(...args),
    windowScaleFactor: (...args: unknown[]) => windowScaleFactorMock(...args),
    windowSetBackgroundColor: (...args: unknown[]) => windowSetBackgroundColorMock(...args),
    windowSetPosition: (...args: unknown[]) => windowSetPositionMock(...args),
    windowSetSize: (...args: unknown[]) => windowSetSizeMock(...args),
    windowSetTheme: (...args: unknown[]) => windowSetThemeMock(...args),
    windowSetTrafficLightPosition: async () => undefined,
    windowOnCloseRequested: (...args: unknown[]) => windowOnCloseRequestedMock(...args),
    windowOnMoved: async (listener: () => void) => {
      if (moveRegistration) return moveRegistration();
      movedListener = listener;
      return () => {
        if (movedListener === listener) {
          movedListener = null;
        }
      };
    },
    windowOnResized: async (listener: () => void) => {
      if (resizeRegistration) return resizeRegistration();
      resizedListener = listener;
      return () => {
        if (resizedListener === listener) {
          resizedListener = null;
        }
      };
    },
  }));

  mock.module('../utils/desktopPlatform', () => ({
    ...actualDesktopPlatform,
    getPlatformChromeState: () => chromeState,
  }));

  mock.module('../utils/pageLifecycle', () => ({
    getPageLifecycleSignal: () => new AbortController().signal,
    isPageShuttingDown: () => pageShuttingDown,
    markPageShuttingDown: (reason?: unknown) => {
      pageShuttingDown = true;
      return reason;
    },
  }));

  mock.module('../utils/devLogger', () => ({
    devLogger: {
      log: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
    },
  }));

  mock.module('../services/tauriIpc', () => ({
    appExitCleanly: (...args: unknown[]) => appExitCleanlyMock(...args),
    appShutdownActiveRuns: (...args: unknown[]) => appShutdownActiveRunsMock(...args),
    appShutdownPrepare: (...args: unknown[]) => appShutdownPrepareMock(...args),
    appInstallerCloseRequestPending: async () => installerClosePending,
    appInstallerCloseRespond: (...args: unknown[]) => appInstallerCloseRespondMock(...args),
    appUpdateExitAfterCleanShutdown: (...args: unknown[]) => appUpdateExitAfterCleanShutdownMock(...args),
  }));
  mock.module('../composition/macroPilotDesktop', () => ({
    macroPilotRuntime: { isStarted: () => true, stop: async () => undefined, start: startPilotMock },
  }));
  startPilotMock.mockClear();
  mock.module('../services/appShutdownGate', () => ({
    beginAppShutdownGate: () => () => undefined,
    isAppShutdownGateActive: () => false,
  }));
};

const loadWindowRestoration = async () => {
  await registerWindowRestorationMocks();
  importCounter += 1;
  return import(`./useWindowRestoration.ts?test=${importCounter}`);
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const createCloseRequestedEvent = () => ({ preventDefault: mock(() => undefined) });

const renderWindowRestorationHook = async (
  useWindowRestoration: () => void
): Promise<{ root: Root; container: HTMLDivElement }> => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  const TestComponent = () => {
    useWindowRestoration();
    return null;
  };

  await act(async () => {
    root.render(React.createElement(TestComponent));
  });

  return { root, container };
};

describe('ensureWindowRestoredOnce', () => {
  beforeEach(() => {
    invocationOrder = [];
    activeSyntheticWork = false;
    approveClose = false;
    resizeRegistration = null;
    moveRegistration = null;
    pageShuttingDown = false;
    closeRequestedListener = null;
    movedListener = null;
    resizedListener = null;
    chromeState = {
      platform: 'macos',
      isTauriWindow: true,
      showCustomWindowControls: false,
      disableCustomDoubleClickZoom: true,
      usesNativeMacosTitlebar: true,
    };
    preferenceValues = {
      windowWidth: 1440,
      windowHeight: 900,
      windowX: 32,
      windowY: 48,
      isMaximized: false,
      nativeMacosTitlebarBg: '#223344',
      nativeMacosTitlebarTheme: 'dark',
    };
    persistedPreferenceValues = {
      windowWidth: 1440,
      windowHeight: 900,
      windowX: 32,
      windowY: 48,
      isMaximized: false,
      windowBootstrapVersion: 2,
    };

    loadPreferencesMock = mock(async (keys: string[]) =>
      Object.fromEntries(
        keys.map((key) => [key, preferenceValues[key]])
      )
    );
    loadPersistedPreferenceMock = mock(async (key: string) => key === "windowPositionVersion" ? persistedPreferenceValues[key] ?? 1 : persistedPreferenceValues[key]);
    savePreferenceMock = mock(async () => undefined);

    showMainWindowMock = mock(async () => {
      invocationOrder.push('show');
    });
    windowAvailableMonitorBoundsMock = mock(async () => [{
      position: { x: 0, y: 0 },
      size: { width: 1728, height: 1117 },
      workArea: {
        position: { x: 0, y: 40 },
        size: { width: 1728, height: 1077 },
      },
    }]);
    appUpdateExitAfterCleanShutdownMock = mock(async () => undefined);
    appExitCleanlyMock = mock(async () => undefined);
    appShutdownActiveRunsMock = mock(async (): Promise<string[]> => []);
    appShutdownPrepareMock = mock(async () => undefined);
    confirmCloseMock = mock(async () => approveClose);
    appInstallerCloseRespondMock = mock(async () => undefined);
    installerClosePending = false;
    windowCurrentMonitorWorkAreaMock = mock(async () => ({
      x: 0,
      y: 40,
      width: 1728,
      height: 1077,
    }));
    windowMaximizeMock = mock(async () => {
      invocationOrder.push('maximize');
    });
    windowIsMaximizedMock = mock(async () => false);
    windowOuterPositionMock = mock(async () => ({ x: 0, y: 0 }));
    windowOuterSizeMock = mock(async () => ({ width: 0, height: 0 }));
    windowPrimaryMonitorWorkAreaMock = mock(async () => ({
      x: 0,
      y: 24,
      width: 1512,
      height: 958,
    }));
    windowScaleFactorMock = mock(async () => 1);
    windowSetBackgroundColorMock = mock(async () => {
      invocationOrder.push('background');
    });
    windowSetPositionMock = mock(async () => {
      invocationOrder.push('position');
    });
    windowSetSizeMock = mock(async () => {
      invocationOrder.push('size');
    });
    windowSetThemeMock = mock(async () => {
      invocationOrder.push('theme');
    });
    windowOnCloseRequestedMock = mock(async (listener: (event: { preventDefault: () => void }) => void | Promise<void>) => {
      closeRequestedListener = listener;
      return () => {
        if (closeRequestedListener === listener) {
          closeRequestedListener = null;
        }
      };
    });
  });

  afterEach(() => {
    closeRequestedListener = null;
    movedListener = null;
    resizedListener = null;
    pageShuttingDown = false;
    mock.restore();
  });

  it('honors declined consent and waits for a geometry flush before an approved exit', async () => {
    const { useWindowRestoration, ensureWindowRestoredOnce } = await loadWindowRestoration();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
    await ensureWindowRestoredOnce();
    activeSyntheticWork = true;
    windowOuterSizeMock = mock(async () => ({ width: 2000, height: 1400 }));
    windowOuterPositionMock = mock(async () => ({ x: 2000, y: 100 }));
    windowScaleFactorMock = mock(async () => 2);
    await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
    expect(appUpdateExitAfterCleanShutdownMock).not.toHaveBeenCalled();
    expect(appShutdownPrepareMock).not.toHaveBeenCalled();
    expect(savePreferenceMock).not.toHaveBeenCalled();
    approveClose = true;
    let release!: () => void;
    const flush = new Promise<void>((resolve) => { release = resolve; });
    savePreferenceMock.mockImplementation(() => flush);
    let close!: Promise<void>;
    await act(async () => { close = Promise.resolve(closeRequestedListener?.(createCloseRequestedEvent())); });
    expect(appUpdateExitAfterCleanShutdownMock).not.toHaveBeenCalled();
    expect(appShutdownPrepareMock).not.toHaveBeenCalled();
    expect(savePreferenceMock).toHaveBeenCalledWith('windowX', 2000);
    expect(savePreferenceMock).toHaveBeenCalledWith('windowWidth', 1000);
    expect(savePreferenceMock).toHaveBeenCalledWith('windowPositionVersion', 1);
    await act(async () => { release(); await close; });
    expect(appUpdateExitAfterCleanShutdownMock).toHaveBeenCalledTimes(1);
    expect(appShutdownPrepareMock).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    container.remove();
  });

  it('requires consent for native calls outside the selected UI and retires them before exit', async () => {
    appShutdownActiveRunsMock.mockImplementation(async () => ['call-only', 'other-plan']);
    const { useWindowRestoration, ensureWindowRestoredOnce } = await loadWindowRestoration();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
    await ensureWindowRestoredOnce();
    try {
      await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
      expect(confirmCloseMock).toHaveBeenCalledTimes(1);
      expect(appShutdownPrepareMock).not.toHaveBeenCalled();
      expect(appUpdateExitAfterCleanShutdownMock).not.toHaveBeenCalled();
      approveClose = true;
      const order: string[] = [];
      appShutdownPrepareMock.mockImplementation(async () => { order.push('retire'); });
      appUpdateExitAfterCleanShutdownMock.mockImplementation(async () => { order.push('exit'); });
      await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
      expect(appShutdownPrepareMock).toHaveBeenCalledWith(['call-only', 'other-plan']);
      expect(order).toEqual(['retire', 'exit']);
    } finally { await act(async () => root.unmount()); container.remove(); }
  });

  it('keeps close retryable when the native activity read or retirement is unavailable', async () => {
    const { useWindowRestoration, ensureWindowRestoredOnce } = await loadWindowRestoration();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
    await ensureWindowRestoredOnce();
    try {
      appShutdownActiveRunsMock.mockImplementationOnce(async () => { throw Error('Unavailable'); });
      await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
      expect(appShutdownPrepareMock).not.toHaveBeenCalled();
      expect(appUpdateExitAfterCleanShutdownMock).not.toHaveBeenCalled();
      appShutdownPrepareMock.mockImplementationOnce(async () => { throw Error('APP_SHUTDOWN_PENDING'); });
      await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
      expect(appUpdateExitAfterCleanShutdownMock).not.toHaveBeenCalled();
      expect(pageShuttingDown).toBe(false);
      await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
      expect(appUpdateExitAfterCleanShutdownMock).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); container.remove(); }
  });

  for (const started of [false, true]) {
    it(`reports native retirement ${started ? 'engaged' : 'not engaged'} and retries without a false resume`, async () => {
      const { useWindowRestoration, ensureWindowRestoredOnce } = await loadWindowRestoration();
      const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
      await ensureWindowRestoredOnce();
      try {
        appShutdownActiveRunsMock.mockImplementation(async () => ['running']);
        approveClose = true;
        appShutdownPrepareMock.mockImplementationOnce(async () => {
          throw { code: 'APP_SHUTDOWN_PENDING', shutdownStarted: started };
        });
        await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
        expect(startPilotMock).toHaveBeenCalledTimes(started ? 0 : 1);
        expect(appUpdateExitAfterCleanShutdownMock).not.toHaveBeenCalled();
        expect(pageShuttingDown).toBe(false);
        const options = closeNotificationMock.mock.calls.at(-1)![1];
        expect(options.description).toContain(started ? 'Task shutdown has begun' : 'Macro is still open');
        await act(async () => { await options.actions[0].onClick(); });
        expect(confirmCloseMock.mock.calls.at(-1)?.[1]).toMatchObject({ cancelLabel: started ? 'Cancel' : 'Keep working' });
        expect(appUpdateExitAfterCleanShutdownMock).toHaveBeenCalledTimes(1);
      } finally { await act(async () => root.unmount()); container.remove(); }
    });
  }

  it('asks again when a native run starts during consent and preserves a second refusal', async () => {
    appShutdownActiveRunsMock.mockImplementationOnce(async () => ['first']);
    appShutdownActiveRunsMock.mockImplementationOnce(async () => ['first', 'new']);
    confirmCloseMock.mockImplementationOnce(async () => true);
    confirmCloseMock.mockImplementationOnce(async () => false);
    const { useWindowRestoration, ensureWindowRestoredOnce } = await loadWindowRestoration();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
    await ensureWindowRestoredOnce();
    try {
      await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
      expect(confirmCloseMock).toHaveBeenCalledTimes(2);
      expect(appShutdownPrepareMock).not.toHaveBeenCalled();
      expect(appUpdateExitAfterCleanShutdownMock).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); container.remove(); }
  });

  it('restores physical coordinates on a denser secondary monitor before sizing', async () => {
    const { ensureWindowRestoredOnce } = await loadWindowRestoration();
    chromeState.platform = 'windows';
    chromeState.usesNativeMacosTitlebar = false;
    preferenceValues = { ...preferenceValues, windowWidth: 1000, windowHeight: 700, windowX: 2000, windowY: 100 };
    windowAvailableMonitorBoundsMock = mock(async () => [
      { position: { x: 0, y: 0 }, size: { width: 1920, height: 1080 }, workArea: { position: { x: 0, y: 0 }, size: { width: 1920, height: 1040 } }, scaleFactor: 1 },
      { position: { x: 1920, y: 0 }, size: { width: 3840, height: 2160 }, workArea: { position: { x: 1920, y: 0 }, size: { width: 3840, height: 2080 } }, scaleFactor: 2 },
    ]);
    await ensureWindowRestoredOnce();
    expect(windowSetPositionMock.mock.calls).toEqual([[2000, 100]]);
    expect(windowSetSizeMock.mock.calls).toEqual([[1000, 700]]);
    expect(invocationOrder.indexOf('position')).toBeLessThan(invocationOrder.indexOf('size'));
  });

  it('centers legacy ambiguous coordinates while preserving logical dimensions', async () => {
    const { ensureWindowRestoredOnce } = await loadWindowRestoration();
    persistedPreferenceValues.windowPositionVersion = 0;
    await ensureWindowRestoredOnce();
    expect(windowSetSizeMock.mock.calls).toEqual([[1440, 900]]);
    expect(windowSetPositionMock.mock.calls).toEqual([[144, 129]]);
  });

  it('still restores and shows the window if every monitor read fails', async () => {
    const { ensureWindowRestoredOnce } = await loadWindowRestoration();
    const reject = async () => { throw new Error('synthetic monitor failure'); };
    windowAvailableMonitorBoundsMock = mock(reject);
    windowCurrentMonitorWorkAreaMock = mock(reject);
    windowPrimaryMonitorWorkAreaMock = mock(reject);
    await ensureWindowRestoredOnce();
    expect(windowSetPositionMock.mock.calls).toHaveLength(1);
    expect(windowSetSizeMock.mock.calls).toHaveLength(1);
    expect(showMainWindowMock.mock.calls).toHaveLength(1);
  });

  it('releases subscriptions that resolve after unmount', async () => {
    const { useWindowRestoration, ensureWindowRestoredOnce } = await loadWindowRestoration();
    let resolveResize!: (cleanup: () => void) => void;
    let resolveMove!: (cleanup: () => void) => void;
    resizeRegistration = () => new Promise((resolve) => { resolveResize = resolve; });
    moveRegistration = () => new Promise((resolve) => { resolveMove = resolve; });
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
    await act(async () => root.unmount());
    const resizeCleanup = mock(() => undefined);
    const moveCleanup = mock(() => undefined);
    await act(async () => { resolveResize(resizeCleanup); resolveMove(moveCleanup); });
    expect(resizeCleanup).toHaveBeenCalledTimes(1);
    expect(moveCleanup).toHaveBeenCalledTimes(1);
    container.remove();
    await ensureWindowRestoredOnce();
  });

  it('releases a successful subscription when its companion fails', async () => {
    const { useWindowRestoration, ensureWindowRestoredOnce } = await loadWindowRestoration();
    const cleanup = mock(() => undefined);
    resizeRegistration = async () => cleanup;
    moveRegistration = async () => { throw new Error('synthetic registration failure'); };
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    expect(cleanup).toHaveBeenCalledTimes(1);
    container.remove();
    await ensureWindowRestoredOnce();
  });

  it('applies the native macOS theme snapshot before showing the window', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowSetBackgroundColorMock.mock.calls).toHaveLength(1);
    expect(windowSetThemeMock.mock.calls).toHaveLength(1);
    expect(showMainWindowMock.mock.calls).toHaveLength(1);
    expect(invocationOrder.indexOf('background')).toBeLessThan(invocationOrder.indexOf('show'));
    expect(invocationOrder.indexOf('theme')).toBeLessThan(invocationOrder.indexOf('show'));
  });

  it('skips native macOS snapshot syncing on non-mac platforms', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    chromeState = {
      platform: 'windows',
      isTauriWindow: true,
      showCustomWindowControls: true,
      disableCustomDoubleClickZoom: false,
      usesNativeMacosTitlebar: false,
    };

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowSetBackgroundColorMock.mock.calls).toHaveLength(0);
    expect(windowSetThemeMock.mock.calls).toHaveLength(0);
    expect(windowCurrentMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(windowPrimaryMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(showMainWindowMock.mock.calls).toHaveLength(1);
  });

  it('bootstraps the first macOS launch maximized before showing the window', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    preferenceValues = {
      windowWidth: 1200,
      windowHeight: 800,
      windowX: null,
      windowY: null,
      isMaximized: false,
      nativeMacosTitlebarBg: '#223344',
      nativeMacosTitlebarTheme: 'dark',
    };
    persistedPreferenceValues = {};

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowCurrentMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(windowPrimaryMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(windowSetSizeMock.mock.calls).toHaveLength(0);
    expect(windowSetPositionMock.mock.calls).toHaveLength(0);
    expect(windowMaximizeMock.mock.calls).toHaveLength(1);
    expect(savePreferenceMock.mock.calls).toEqual([
      ['isMaximized', true],
      ['windowBootstrapVersion', 2],
    ]);
    expect(invocationOrder.indexOf('maximize')).toBeLessThan(invocationOrder.indexOf('show'));
  });

  it('migrates the legacy macOS 1200x800 bootstrap once to a maximized launch', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    preferenceValues = {
      windowWidth: 1200,
      windowHeight: 800,
      windowX: 32,
      windowY: 48,
      isMaximized: false,
      nativeMacosTitlebarBg: '#223344',
      nativeMacosTitlebarTheme: 'dark',
    };
    persistedPreferenceValues = {
      windowWidth: 1200,
      windowHeight: 800,
      windowX: 32,
      windowY: 48,
      isMaximized: false,
    };

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowCurrentMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(windowSetSizeMock.mock.calls).toHaveLength(0);
    expect(windowSetPositionMock.mock.calls).toHaveLength(0);
    expect(windowMaximizeMock.mock.calls).toHaveLength(1);
    expect(savePreferenceMock.mock.calls).toEqual([
      ['isMaximized', true],
      ['windowBootstrapVersion', 2],
    ]);
  });

  it('preserves a custom persisted macOS window size when the bootstrap version is already current', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowCurrentMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(windowPrimaryMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(windowSetSizeMock.mock.calls).toEqual([[1440, 900]]);
    expect(windowSetPositionMock.mock.calls).toEqual([[32, 48]]);
    expect(savePreferenceMock.mock.calls).toHaveLength(0);
  });

  it('moves a disconnected secondary-monitor window into the current visible work area', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    chromeState = {
      platform: 'windows',
      isTauriWindow: true,
      showCustomWindowControls: true,
      disableCustomDoubleClickZoom: false,
      usesNativeMacosTitlebar: false,
    };
    preferenceValues = {
      ...preferenceValues,
      windowWidth: 1400,
      windowHeight: 900,
      windowX: 3000,
      windowY: 100,
    };

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowSetSizeMock.mock.calls).toEqual([[1400, 900]]);
    expect(windowSetPositionMock.mock.calls).toEqual([[328, 100]]);
  });

  it('keeps a valid negative position on a monitor to the left', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    chromeState = {
      platform: 'windows',
      isTauriWindow: true,
      showCustomWindowControls: true,
      disableCustomDoubleClickZoom: false,
      usesNativeMacosTitlebar: false,
    };
    windowAvailableMonitorBoundsMock = mock(async () => [
      {
        position: { x: -1600, y: 0 },
        size: { width: 1600, height: 900 },
        workArea: { position: { x: -1600, y: 0 }, size: { width: 1600, height: 860 } },
      },
      {
        position: { x: 0, y: 0 },
        size: { width: 1728, height: 1117 },
        workArea: { position: { x: 0, y: 40 }, size: { width: 1728, height: 1077 } },
      },
    ]);
    preferenceValues = {
      ...preferenceValues,
      windowWidth: 1200,
      windowHeight: 800,
      windowX: -1400,
      windowY: 40,
    };

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowSetPositionMock.mock.calls).toEqual([[-1400, 40]]);
  });

  it('clamps oversized restored dimensions to the monitor work area', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    chromeState = {
      platform: 'windows',
      isTauriWindow: true,
      showCustomWindowControls: true,
      disableCustomDoubleClickZoom: false,
      usesNativeMacosTitlebar: false,
    };
    preferenceValues = {
      ...preferenceValues,
      windowWidth: 3000,
      windowHeight: 2000,
      windowX: 0,
      windowY: 40,
    };

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowSetSizeMock.mock.calls).toEqual([[1728, 1077]]);
    expect(windowSetPositionMock.mock.calls).toEqual([[0, 40]]);
  });

  it('retries a transient main-window display failure before leaving the app hidden', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    let attempts = 0;
    showMainWindowMock = mock(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('window not ready');
    });

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(showMainWindowMock.mock.calls).toHaveLength(2);
  });

  it('does not migrate an already customized macOS window state from an older bootstrap version', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    persistedPreferenceValues = {
      windowWidth: 1380,
      windowHeight: 860,
      windowX: 20,
      windowY: 30,
      isMaximized: false,
    };
    preferenceValues = {
      windowWidth: 1380,
      windowHeight: 860,
      windowX: 20,
      windowY: 30,
      isMaximized: false,
      nativeMacosTitlebarBg: '#223344',
      nativeMacosTitlebarTheme: 'dark',
    };

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowCurrentMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(windowSetSizeMock.mock.calls).toEqual([[1380, 860]]);
    expect(windowSetPositionMock.mock.calls).toEqual([[20, 40]]);
    expect(savePreferenceMock.mock.calls).toEqual([['windowBootstrapVersion', 2]]);
  });

  it('keeps maximized macOS windows maximized and records the new bootstrap version', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    persistedPreferenceValues = {
      windowWidth: 1200,
      windowHeight: 800,
      isMaximized: true,
    };
    preferenceValues = {
      windowWidth: 1200,
      windowHeight: 800,
      windowX: 32,
      windowY: 48,
      isMaximized: true,
      nativeMacosTitlebarBg: '#223344',
      nativeMacosTitlebarTheme: 'dark',
    };

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowCurrentMonitorWorkAreaMock.mock.calls).toHaveLength(0);
    expect(windowSetSizeMock.mock.calls).toHaveLength(0);
    expect(windowSetPositionMock.mock.calls).toHaveLength(0);
    expect(windowMaximizeMock.mock.calls).toHaveLength(1);
    expect(savePreferenceMock.mock.calls).toEqual([
      ['isMaximized', true],
      ['windowBootstrapVersion', 2],
    ]);
  });

  it('falls back to the primary monitor work area when default maximize fails', async () => {
    const { __resetWindowRestorationForTests, ensureWindowRestoredOnce } = await loadWindowRestoration();
    preferenceValues = {
      windowWidth: 1200,
      windowHeight: 800,
      windowX: null,
      windowY: null,
      isMaximized: false,
      nativeMacosTitlebarBg: '#223344',
      nativeMacosTitlebarTheme: 'dark',
    };
    persistedPreferenceValues = {};
    windowMaximizeMock = mock(async () => {
      invocationOrder.push('maximize');
      throw new Error('maximize not available');
    });
    windowCurrentMonitorWorkAreaMock = mock(async () => null);

    __resetWindowRestorationForTests();
    await ensureWindowRestoredOnce();

    expect(windowMaximizeMock.mock.calls).toHaveLength(1);
    expect(windowCurrentMonitorWorkAreaMock.mock.calls).toHaveLength(1);
    expect(windowPrimaryMonitorWorkAreaMock.mock.calls).toHaveLength(1);
    expect(windowSetSizeMock.mock.calls).toEqual([[1512, 958]]);
    expect(windowSetPositionMock.mock.calls).toEqual([[0, 24]]);
    expect(savePreferenceMock.mock.calls).toEqual([
      ['windowWidth', 1512],
      ['windowHeight', 958],
      ['windowX', 0],
      ['windowY', 24],
      ['windowPositionVersion', 1],
      ['isMaximized', false],
      ['windowBootstrapVersion', 2],
    ]);
  });

  it('skips showing the window when close is requested before restore completes', async () => {
    const { __resetWindowRestorationForTests, useWindowRestoration } = await loadWindowRestoration();
    let releasePreferences: () => void = () => undefined;
    const preferenceGate = new Promise<void>((resolve) => {
      releasePreferences = resolve;
    });
    loadPreferencesMock = mock(
      async () => {
        await preferenceGate;
        return Object.fromEntries(Object.entries(preferenceValues));
      }
    );

    __resetWindowRestorationForTests();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);

    expect(typeof closeRequestedListener).toBe('function');

    await act(async () => {
      await closeRequestedListener?.(createCloseRequestedEvent());
    });

    releasePreferences();

    await act(async () => {
      await Promise.resolve();
    });

    expect(showMainWindowMock.mock.calls).toHaveLength(0);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('skips showing the window when close is requested during the bootstrap delay', async () => {
    const { __resetWindowRestorationForTests, useWindowRestoration } = await loadWindowRestoration();

    __resetWindowRestorationForTests();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);

    expect(typeof closeRequestedListener).toBe('function');

    await delay(10);
    await act(async () => {
      await closeRequestedListener?.(createCloseRequestedEvent());
    });
    await delay(70);

    expect(showMainWindowMock.mock.calls).toHaveLength(0);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  for (const prompt of [1, 2]) {
    it(`reschedules a pending position save after declining close prompt ${prompt}`, async () => {
      appShutdownActiveRunsMock.mockImplementationOnce(async () => ['first']);
      if (prompt === 2) {
        appShutdownActiveRunsMock.mockImplementationOnce(async () => ['first', 'new']);
        confirmCloseMock.mockImplementationOnce(async () => true);
      }
      const { useWindowRestoration, ensureWindowRestoredOnce } = await loadWindowRestoration();
      const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
      await ensureWindowRestoredOnce();
      windowOuterPositionMock.mockResolvedValue({ x: 320, y: 180 });
      jest.useFakeTimers();
      try {
        movedListener?.();
        jest.advanceTimersByTime(250);
        await act(async () => { await closeRequestedListener?.(createCloseRequestedEvent()); });
        expect(confirmCloseMock).toHaveBeenCalledTimes(prompt);
        await act(async () => { jest.advanceTimersByTime(499); });
        expect(savePreferenceMock).not.toHaveBeenCalled();
        await act(async () => { jest.advanceTimersByTime(1); });
        expect(savePreferenceMock).toHaveBeenCalledWith('windowX', 320);
        expect(savePreferenceMock).toHaveBeenCalledWith('windowY', 180);
      } finally {
        jest.useRealTimers();
        await act(async () => root.unmount());
        container.remove();
      }
    });
  }

  it('cancels the pending window save debounce when close is requested', async () => {
    const { __resetWindowRestorationForTests, useWindowRestoration } = await loadWindowRestoration();

    __resetWindowRestorationForTests();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);

    await delay(80);
    savePreferenceMock.mockClear();

    expect(typeof movedListener).toBe('function');
    expect(typeof closeRequestedListener).toBe('function');

    movedListener?.();
    const closeEvent = createCloseRequestedEvent();
    await act(async () => {
      await closeRequestedListener?.(closeEvent);
    });
    await delay(650);

    expect(savePreferenceMock.mock.calls).toHaveLength(6);
    expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(appUpdateExitAfterCleanShutdownMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('prevents repeated close requests while a clean close is pending', async () => {
    let finishCleanShutdown!: () => void;
    appUpdateExitAfterCleanShutdownMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishCleanShutdown = resolve; }),
    );
    const { __resetWindowRestorationForTests, useWindowRestoration } = await loadWindowRestoration();

    __resetWindowRestorationForTests();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
    await delay(80);

    const firstClose = createCloseRequestedEvent();
    const secondClose = createCloseRequestedEvent();
    const firstRequest = closeRequestedListener?.(firstClose);
    await delay(10);
    await closeRequestedListener?.(secondClose);

    expect(firstClose.preventDefault).toHaveBeenCalledTimes(1);
    expect(secondClose.preventDefault).toHaveBeenCalledTimes(1);

    finishCleanShutdown();
    await firstRequest;
    await act(async () => { root.unmount(); });
    container.remove();
  });

  it('acknowledges a manual installer request and exits through Tauri', async () => {
    installerClosePending = true;
    const { __resetWindowRestorationForTests, useWindowRestoration } = await loadWindowRestoration();

    __resetWindowRestorationForTests();
    const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
    await delay(80);
    await closeRequestedListener?.(createCloseRequestedEvent());

    expect(appInstallerCloseRespondMock).toHaveBeenCalledWith(true);
    expect(appExitCleanlyMock).toHaveBeenCalledTimes(1);
    expect(appUpdateExitAfterCleanShutdownMock).toHaveBeenCalledTimes(0);

    await act(async () => { root.unmount(); });
    container.remove();
  });
  for (const manualInstaller of [false, true]) {
    it(`keeps Pilot stopped when ${manualInstaller ? 'installer' : 'regular'} exit rejects after retirement`, async () => {
      installerClosePending = manualInstaller;
      const { __resetWindowRestorationForTests, useWindowRestoration } = await loadWindowRestoration();
      const exit = manualInstaller ? appExitCleanlyMock : appUpdateExitAfterCleanShutdownMock;
      exit.mockImplementationOnce(async () => { throw Error('Exit failed'); });
      __resetWindowRestorationForTests();
      const { root, container } = await renderWindowRestorationHook(useWindowRestoration);
      await delay(80);
      await closeRequestedListener?.(createCloseRequestedEvent());
      expect(startPilotMock).not.toHaveBeenCalled();
      expect(pageShuttingDown).toBe(false);
      await closeRequestedListener?.(createCloseRequestedEvent());
      expect(exit).toHaveBeenCalledTimes(2);
      expect(startPilotMock).not.toHaveBeenCalled();
      expect(pageShuttingDown).toBe(true);
      await act(async () => { root.unmount(); });
      container.remove();
    });
  }

});
