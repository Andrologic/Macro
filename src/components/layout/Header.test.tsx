import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { openWorkflowRun030 } from '../../services/operateWorkspace';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getMacosTrafficLightPosition,
  getTitleBarLayout,
} from './titleBarLayout';

const actualTauriWindow = await import('../../services/tauriWindow');
const actualDesktopPlatform = await import('../../utils/desktopPlatform');

type AppMode = 'Chat' | 'Architect' | 'Implement';

type AppStoreState = {
  mode: AppMode;
  selectedTaskId: string | null;
  setMode: (mode: AppMode) => void;
  openSettings: () => void;
  uiZoomMode: 'auto' | 'override';
  uiZoomLevel: number;
};

type TauriWindowState = {
  isAvailable: boolean;
  toggleMaximize: () => void;
  startDragging: () => void;
};

let appState: AppStoreState;
let tauriWindowState: TauriWindowState;
let windowSetTrafficLightPositionMock: ReturnType<typeof mock>;
let chromeState: {
  platform: 'macos' | 'windows' | 'linux' | 'web';
  isTauriWindow: boolean;
  showCustomWindowControls: boolean;
  disableCustomDoubleClickZoom: boolean;
  usesNativeMacosTitlebar: boolean;
};
let importCounter = 0;

const createStoreHook = <T,>(getSnapshot: () => T) => {
  const hook = ((selector?: (state: T) => unknown) => {
    const snapshot = getSnapshot();
    return selector ? selector(snapshot) : snapshot;
  }) as ((selector?: (state: T) => unknown) => unknown) & {
    getState: () => T;
    setState: (patch: Partial<T>) => void;
    subscribe: () => () => void;
  };

  hook.getState = getSnapshot;
  hook.setState = (patch) => Object.assign(getSnapshot() as object, patch);
  hook.subscribe = () => () => undefined;
  return hook;
};

const useAppStore = createStoreHook(() => appState);

const registerHeaderMocks = () => {
  mock.restore();

  mock.module('react-i18next', () => ({
    initReactI18next: {
      type: '3rdParty',
      init: () => undefined,
    },
    useTranslation: () => ({
      t: (key: string, fallback?: string) => fallback ?? key,
      i18n: {
        language: 'en-US',
        changeLanguage: mock(async () => undefined),
      },
    }),
  }));

  mock.module('../../stores/useAppStore', () => ({
    useAppStore,
  }));

  mock.module('../../hooks/useTauriWindow', () => ({
    useTauriWindow: () => tauriWindowState,
  }));

  mock.module('../../services/tauriWindow', () => ({
    ...actualTauriWindow,
    windowSetTrafficLightPosition: (...args: [number, number]) =>
      windowSetTrafficLightPositionMock(...args),
  }));
  mock.module('../../services/tauriWindow.ts', () => ({
    ...actualTauriWindow,
    windowSetTrafficLightPosition: (...args: [number, number]) =>
      windowSetTrafficLightPositionMock(...args),
  }));

  mock.module('../../utils/desktopPlatform', () => ({
    ...actualDesktopPlatform,
    getPlatformChromeState: () => chromeState,
  }));

  mock.module('../ui/Logo', () => ({
    Logo: () => <span data-testid="logo" />,
  }));
};

const loadHeader = async () => {
  registerHeaderMocks();
  importCounter += 1;
  return import(`./Header.tsx?test=${importCounter}`);
};

describe('Header', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    appState = {
      mode: 'Architect',
      selectedTaskId: null,
      setMode: () => undefined,
      openSettings: () => undefined,
      uiZoomMode: 'auto',
      uiZoomLevel: 1,
    };
    tauriWindowState = {
      isAvailable: true,
      toggleMaximize: () => undefined,
      startDragging: () => undefined,
    };
    windowSetTrafficLightPositionMock = mock(() => Promise.resolve());
    chromeState = {
      platform: 'windows',
      isTauriWindow: true,
      showCustomWindowControls: true,
      disableCustomDoubleClickZoom: false,
      usesNativeMacosTitlebar: false,
    };
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = null;
    openWorkflowRun030(null);
    container?.remove();
    container = null;
  });

  it('uses the default centered layout on Windows', async () => {
    const { Header } = await loadHeader();
    const html = renderToStaticMarkup(
      <Header
        isLeftOpen
        isRightOpen
        onToggleLeft={() => undefined}
        onToggleRight={() => undefined}
      />
    );

    expect(html).toContain('--macro-titlebar-height:48px');
    expect(html).toContain('macro-topbar-inner');
    expect(html).toContain('macro-topbar-center');
    expect(html).toContain('macro-topbar-brand-label hidden lg:inline-flex');
    expect(html).toContain('data-tour-id="notification-center"');
    expect(html).toContain('title="Minimize"');
    expect(html).toContain('title="Maximize"');
    expect(html).toContain('title="Close"');
    expect(html).not.toContain('macro-native-titlebar');
  });

  it('dismisses the compact mode picker from the trigger and portal without switching modes', async () => {
    const { Header } = await loadHeader();
    const setMode = mock(() => undefined);
    appState.setMode = setMode;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<Header isLeftOpen isRightOpen onToggleLeft={() => undefined} onToggleRight={() => undefined} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>('button[data-tour-id="mode-switcher"]')!;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    for (const fromPortal of [false, true]) {
      await act(async () => { trigger.click(); });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      const options = Array.from(document.querySelectorAll<HTMLButtonElement>('body > div > button'))
        .filter((button) => !container?.contains(button));
      const active = options.find((button) => button.textContent === trigger.textContent)!;
      expect(active.classList.contains('text-card-foreground')).toBe(true);
      expect(active.classList.contains('bg-primary/10')).toBe(true);
      const target = fromPortal ? options.find((button) => button !== active)! : trigger;
      target.focus();
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(active.isConnected).toBe(false);
      expect(document.activeElement).toBe(trigger);
    }
    expect(setMode).not.toHaveBeenCalled();
  });

  it('only exposes the Operate right-panel toggle while an execution is open', async () => {
    const { Header } = await loadHeader();
    const render = () => renderToStaticMarkup(
      <Header
        isLeftOpen
        isRightOpen
        onToggleLeft={() => undefined}
        onToggleRight={() => undefined}
      />
    );

    expect(render()).toContain('data-tour-id="toggle-left-panel"');
    appState.mode = 'Chat';
    expect(render()).toContain('data-tour-id="toggle-left-panel"');
    appState.mode = 'Implement';
    expect(render()).toContain('data-tour-id="toggle-left-panel"');
    expect(render()).toContain('Operate');
    expect(render()).not.toContain('data-tour-id="toggle-right-panel"');
    openWorkflowRun030({ scope: { systemStartId: 'run-1' } } as Parameters<typeof openWorkflowRun030>[0]);
    expect(render()).toContain('data-tour-id="toggle-right-panel"');
  });

  it('adds and withdraws an internal view through the live registry', async () => {
    const { Header } = await loadHeader();
    const { workspaceViews } = await import('../../composition/workspaceViews');
    const { useWorkspaceSessionsStore } = await import('../../stores/useWorkspaceSessionsStore');
    appState.mode = 'Chat';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<Header isLeftOpen isRightOpen onToggleLeft={() => undefined} onToggleRight={() => undefined} />);
      workspaceViews.register({
        id: 'view.synthetic-header', workspaceId: 'workspace.chat', owner: 'test.header', order: 10,
        label: 'Synthetic inspector', labelKey: 'test.inspector', icon: 'layers', panels: {},
      });
    });
    try {
      const button = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === 'Synthetic inspector');
      expect(button).toBeDefined();
      await act(async () => { button?.click(); });
      expect(container.querySelector('[data-tour-id="toggle-left-panel"]')).toBeNull();
      expect(container.querySelector('[data-tour-id="toggle-right-panel"]')).toBeNull();
      expect(appState.mode).toBe('Chat');
      await act(async () => { workspaceViews.removeOwner('test.header'); });
      expect(container.textContent).not.toContain('Synthetic inspector');
      expect(container.querySelector('[data-tour-id="toggle-left-panel"]')).not.toBeNull();
    } finally {
      await act(async () => { workspaceViews.removeOwner('test.header'); useWorkspaceSessionsStore.setState({ sessions: {} }); });
    }
  });

  it('does not expose the retired project picker in the header', async () => {
    const { Header } = await loadHeader();
    const render = () => renderToStaticMarkup(
      <Header
        isLeftOpen
        isRightOpen
        onToggleLeft={() => undefined}
        onToggleRight={() => undefined}
      />
    );

    expect(render()).not.toContain('data-tour-id="project-picker"');
    appState.mode = 'Implement';
    expect(render()).not.toContain('data-tour-id="project-picker"');
    appState.mode = 'Chat';
    expect(render()).not.toContain('data-tour-id="project-picker"');
  });

  it('uses a single native macOS top bar without custom window controls', async () => {
    const { Header } = await loadHeader();
    chromeState = {
      platform: 'macos',
      isTauriWindow: true,
      showCustomWindowControls: false,
      disableCustomDoubleClickZoom: true,
      usesNativeMacosTitlebar: true,
    };

    const html = renderToStaticMarkup(
      <Header
        isLeftOpen
        isRightOpen
        onToggleLeft={() => undefined}
        onToggleRight={() => undefined}
      />
    );

    expect(html).toContain('--macro-titlebar-height:56px');
    expect(html).toContain('macro-topbar--native-macos');
    expect(html).toContain('macro-topbar-brand-label inline-flex');
    expect(html).not.toContain('title="Minimize"');
    expect(html).not.toContain('title="Maximize"');
    expect(html).not.toContain('title="Close"');
    expect(html).not.toContain('macro-native-titlebar');
  });

  it('keeps a single top bar contract across platforms', () => {
    expect(
      getTitleBarLayout({ platform: 'macos', usesNativeMacosTitlebar: true })
    ).toEqual({
      titleBarHeightPx: 56,
    });
    expect(
      getTitleBarLayout({ platform: 'windows', usesNativeMacosTitlebar: false })
    ).toEqual({
      titleBarHeightPx: 48,
    });
    expect(getMacosTrafficLightPosition(1)).toEqual({
      x: 15,
      y: 30,
    });
    expect(getMacosTrafficLightPosition(1.5)).toEqual({
      x: 23,
      y: 45,
    });
    expect(getMacosTrafficLightPosition(2)).toEqual({
      x: 30,
      y: 60,
    });
  });

  it('repositions native macOS traffic lights when ui zoom changes', async () => {
    const { Header } = await loadHeader();
    chromeState = {
      platform: 'macos',
      isTauriWindow: true,
      showCustomWindowControls: false,
      disableCustomDoubleClickZoom: true,
      usesNativeMacosTitlebar: true,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Header
          isLeftOpen
          isRightOpen
          onToggleLeft={() => undefined}
          onToggleRight={() => undefined}
        />
      );
      await Promise.resolve();
    });

    expect(windowSetTrafficLightPositionMock).toHaveBeenCalledWith(15, 30);

    windowSetTrafficLightPositionMock.mockClear();
    appState = {
      ...appState,
      uiZoomMode: 'override',
      uiZoomLevel: 1.5,
    };

    await act(async () => {
      root?.render(
        <Header
          isLeftOpen
          isRightOpen
          onToggleLeft={() => undefined}
          onToggleRight={() => undefined}
        />
      );
      await Promise.resolve();
    });

    expect(windowSetTrafficLightPositionMock).toHaveBeenCalledWith(23, 45);

    windowSetTrafficLightPositionMock.mockClear();
    appState = {
      ...appState,
      uiZoomMode: 'auto',
      uiZoomLevel: 1.5,
    };

    await act(async () => {
      root?.render(
        <Header
          isLeftOpen
          isRightOpen
          onToggleLeft={() => undefined}
          onToggleRight={() => undefined}
        />
      );
      await Promise.resolve();
    });

    expect(windowSetTrafficLightPositionMock).toHaveBeenCalledWith(15, 30);
  });

  it('leaves fullscreen traffic light recovery to the native macOS layer', async () => {
    const { Header } = await loadHeader();
    chromeState = {
      platform: 'macos',
      isTauriWindow: true,
      showCustomWindowControls: false,
      disableCustomDoubleClickZoom: true,
      usesNativeMacosTitlebar: true,
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Header
          isLeftOpen
          isRightOpen
          onToggleLeft={() => undefined}
          onToggleRight={() => undefined}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(windowSetTrafficLightPositionMock).toHaveBeenCalledWith(15, 30);

    windowSetTrafficLightPositionMock.mockClear();

    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await Promise.resolve();
    });

    expect(windowSetTrafficLightPositionMock).not.toHaveBeenCalled();
  });

  it('starts dragging on macOS title bar mouse down', async () => {
    const { resolveMacosTitlebarMouseAction } = await loadHeader();
    expect(
      resolveMacosTitlebarMouseAction({
        button: 0,
        clickCount: 1,
        isNoDragZone: false,
        isInteractiveElement: false,
      })
    ).toBe('start-dragging');
  });

  it('toggles maximize on macOS title bar double click', async () => {
    const { resolveMacosTitlebarMouseAction } = await loadHeader();
    expect(
      resolveMacosTitlebarMouseAction({
        button: 0,
        clickCount: 2,
        isNoDragZone: false,
        isInteractiveElement: false,
      })
    ).toBe('toggle-maximize');
  });

  it('keeps interactive macOS zones out of drag handling', async () => {
    const { resolveMacosTitlebarMouseAction } = await loadHeader();
    expect(
      resolveMacosTitlebarMouseAction({
        button: 0,
        clickCount: 1,
        isNoDragZone: true,
        isInteractiveElement: false,
      })
    ).toBe('none');
    expect(
      resolveMacosTitlebarMouseAction({
        button: 0,
        clickCount: 2,
        isNoDragZone: false,
        isInteractiveElement: true,
      })
    ).toBe('none');
  });
});
