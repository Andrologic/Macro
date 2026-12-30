import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { createTranslationMock, installReactI18nextMock } from './test-utils/reactI18nextMock';
import { modalLoaders } from './components/modals/modalLoaders';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { inspectionFixture030 } from './services/agsdl/runInspection030.testSupport';
import { closeServerItem, openServerItem, openWorkflowRun030, setOperateGraphOpen } from './services/operateWorkspace';
import { serverExample } from './services/operateServerInbox.testSupport';
import { useArchitectLibraryStore } from './stores/useArchitectLibraryStore';
import { useCodeFileStore } from './stores/useCodeFileStore';
import { useConversationArchiveStore } from './stores/useConversationArchiveStore';

const modalImports: string[] = [];

type AppStoreState = {
  settingsOpen: boolean;
  closeSettings: () => void;
  mode: 'Chat' | 'Architect' | 'Implement';
  selectedTaskId: string | null;
  isLeftPanelOpen: boolean;
  isRightPanelOpen: boolean;
  setLeftPanelOpen: (open: boolean) => void;
  setRightPanelOpen: (open: boolean) => void;
  leftPanelWidth: number;
  architectLeftPanelWidth: number;
  rightPanelWidth: number;
  setLeftPanelWidth: (width: number) => void;
  setArchitectLeftPanelWidth: (width: number) => void;
  setRightPanelWidth: (width: number) => void;
};

type AppBootstrapSnapshot = {
  phase: 'idle' | 'critical' | 'resuming' | 'ready' | 'error';
  critical: boolean;
  high: boolean;
  normal: boolean;
  low: boolean;
  ready: boolean;
  errors: Record<string, string>;
  warnings: Record<string, string>;
  startupError: {
    message: string;
    failedSteps: string[];
    details?: string;
  } | null;
};

let appState: AppStoreState;
let toggleLeftFromShortcut: (() => void) | undefined;
let toggleRightFromShortcut: (() => void) | undefined;
let appBootstrapSnapshot: AppBootstrapSnapshot;
let importCounter = 0;
let browserRuntimeEnabled = false;

const restartBootstrapMock = mock(async () => undefined);
const retryArchitectLibraryMock = mock(async () => undefined);
const actualRuntimeBridge = await import("./services/tauriRuntimeBridge");
const actualDesktopPlatform = await import('./utils/desktopPlatform');
const actualAppBootstrap = await import('./services/appBootstrap');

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
const hydrateArchivedConversationIdsMock = mock(async () => undefined);
const hydrateArchivedConversationIds =
  useConversationArchiveStore.getState().hydrateArchivedConversationIds;

const registerAppMocks = () => {
  mock.restore();

  mock.module('./services/tauriRuntimeBridge', () => ({
    ...actualRuntimeBridge,
    isBrowserRuntimeBridgeEnabled: () => browserRuntimeEnabled,
  }));

  mock.module('./hooks/useWindowRestoration', () => ({
    useWindowRestoration: () => undefined,
  }));

  mock.module('./hooks/useUiZoom', () => ({
    useUiZoom: () => undefined,
  }));

  mock.module('./hooks/useGlobalShortcuts', () => ({
    useGlobalShortcuts: (onToggleLeft?: () => void, onToggleRight?: () => void) => {
      toggleLeftFromShortcut = onToggleLeft;
      toggleRightFromShortcut = onToggleRight;
    },
  }));

  mock.module('./stores/useAppStore', () => ({
    useAppStore,
  }));

  mock.module('./components/layout/Header', () => ({
    Header: () => <header data-testid="mock-header" />,
  }));

  mock.module('./components/ui/Toaster', () => ({
    Toaster: () => <div data-testid="mock-toaster" />,
  }));

  mock.module('./components/layout/ModeRouter', () => ({
    ModeRouter: ({ panel }: { panel: 'left' | 'center' | 'right' }) => (
      <section data-testid={`panel-${panel}`} />
    ),
  }));

  mock.module('./components/shared/Skeleton', () => ({
    Skeleton: ({ className }: { className?: string }) => (
      <div className={className} data-testid="mock-skeleton" />
    ),
  }));

  mock.module('./utils/desktopPlatform', () => ({
    ...actualDesktopPlatform,
    getPlatformChromeState: () => ({
      platform: 'windows',
      isTauriWindow: false,
      showCustomWindowControls: false,
      disableCustomDoubleClickZoom: false,
      usesNativeMacosTitlebar: false,
    }),
  }));

  mock.module('./services/appBootstrap', () => ({
    ...actualAppBootstrap,
    appBootstrap: {
      getSnapshot: () => appBootstrapSnapshot,
      subscribe: () => () => undefined,
      ensureStarted: () => Promise.resolve(),
      restart: restartBootstrapMock,
      retryArchitectLibrary: retryArchitectLibraryMock,
    },
  }));

  mock.module('./composition/settings/ServerSettingsModal', () => {
    modalImports.push('settings');
    return { default: () => <div data-testid="mock-settings" /> };
  });

  mock.module('./components/modals/CodeFileViewerModal', () => {
    modalImports.push('viewer');
    return { default: () => <div data-testid="mock-viewer" /> };
  });

  mock.module('./components/modals/ReleaseNotesModal', () => ({
    default: ({ enabled }: { enabled: boolean }) =>
      enabled ? <div data-testid="mock-release-notes" /> : null,
  }));

  mock.module('./components/updates/AppUpdateController', () => ({
    default: ({ enabled }: { enabled: boolean }) =>
      enabled ? <div data-testid="mock-update-controller" /> : null,
  }));
};

const frenchLabels = {
  'startup.loading': 'Démarrage de Macro…',
  'common.resizeLeftPanel': 'Redimensionner le panneau gauche',
  'common.resizeRightPanel': 'Redimensionner le panneau droit',
};

const loadApp = async (translations: Record<string, string> = {}) => {
  installReactI18nextMock(createTranslationMock(translations));
  registerAppMocks();
  importCounter += 1;
  return import(`./App.tsx?test=${importCounter}`);
};

describe('App layout containment', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    modalImports.length = 0;
    browserRuntimeEnabled = false;
    restartBootstrapMock.mockClear();
    retryArchitectLibraryMock.mockClear();
    hydrateArchivedConversationIdsMock.mockClear();
    useConversationArchiveStore.setState({
      hydrateArchivedConversationIds: hydrateArchivedConversationIdsMock,
    });
    appState = {
      settingsOpen: false,
      closeSettings: () => { appState.settingsOpen = false; },
      mode: 'Chat',
      selectedTaskId: null,
      isLeftPanelOpen: true,
      isRightPanelOpen: true,
      setLeftPanelOpen: () => undefined,
      setRightPanelOpen: () => undefined,
      leftPanelWidth: 320,
      architectLeftPanelWidth: 340,
      rightPanelWidth: 360,
      setLeftPanelWidth: () => undefined,
      setArchitectLeftPanelWidth: () => undefined,
      setRightPanelWidth: () => undefined,
    };

    appBootstrapSnapshot = {
      phase: 'ready',
      critical: true,
      high: true,
      normal: true,
      low: true,
      ready: true,
      errors: {},
      warnings: {},
      startupError: null,
    };
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }

    root = null;
    useCodeFileStore.getState().closeFileViewer();
    openWorkflowRun030(null);
    container?.remove();
    container = null;
    useConversationArchiveStore.setState({ hydrateArchivedConversationIds });
    mock.restore();
  });

  it('loads each modal module only on first open while update controllers stay active', async () => {
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root?.render(<App />); });

    expect(modalImports).toEqual([]);
    const controller = container.querySelector('[data-testid="mock-update-controller"]');
    const notes = container.querySelector('[data-testid="mock-release-notes"]');
    expect(controller).not.toBeNull();
    expect(notes).not.toBeNull();

    appState.settingsOpen = true;
    await act(async () => { root?.render(<App />); });
    expect(modalImports).toEqual(['settings']);
    expect(container.querySelector('[data-testid="mock-settings"]')).not.toBeNull();

    appState.settingsOpen = false;
    await act(async () => {
      root?.render(<App />);
      useCodeFileStore.getState().openFileViewer('example.ts', '');
    });
    expect(modalImports).toEqual(['settings', 'viewer']);
    expect(container.querySelector('[data-testid="mock-settings"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-viewer"]')).not.toBeNull();
    await act(async () => { useCodeFileStore.getState().closeFileViewer(); });
    expect(container.querySelector('[data-testid="mock-viewer"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-update-controller"]')).toBe(controller);
    expect(container.querySelector('[data-testid="mock-release-notes"]')).toBe(notes);
  });

  it('keeps the workspace mounted when settings fail, close, reopen and retry', async () => {
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container, { onCaughtError: () => undefined });
    const render = async () => act(async () => { root?.render(<App />); });
    await render();
    const center = container.querySelector('[data-testid="panel-center"]');
    expect(center).not.toBeNull();

    const load = spyOn(modalLoaders, 'settings')
      .mockRejectedValueOnce(new Error('Settings chunk unavailable'))
      .mockRejectedValueOnce(new Error('Settings chunk still unavailable'));
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
        .find(element => element.textContent === label);
      expect(button).toBeDefined();
      await act(async () => { button?.click(); });
    };

    appState.settingsOpen = true;
    await render();
    expect(container.querySelector('[data-testid="panel-center"]')).toBe(center);
    await click('Close');
    expect(appState.settingsOpen).toBe(false);
    await render();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    appState.settingsOpen = true;
    await render();
    expect(load).toHaveBeenCalledTimes(2);
    await click('Retry');
    expect(load).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[data-testid="mock-settings"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="panel-center"]')).toBe(center);
  });

  it('renders the app shell and primary wrappers with overflow confinement classes', async () => {
    const { default: App } = await loadApp();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const shell = container.querySelector('.macro-app-shell') as HTMLDivElement | null;
    expect(shell).not.toBeNull();
    expect(shell?.style.gridTemplateRows).toBe('48px minmax(0, 1fr)');
    expect(shell?.className).toContain('h-full');
    expect(shell?.className).toContain('w-full');
    expect(shell?.className).toContain('min-h-0');
    expect(shell?.className).toContain('min-w-0');
    expect(shell?.className).toContain('overflow-hidden');
    expect(shell?.className).not.toContain('h-screen');
    expect(shell?.className).not.toContain('w-screen');
    expect(container.querySelector('[data-testid="mock-release-notes"]')).not.toBeNull();

    const mainContentWrapper = shell?.children.item(1) as HTMLDivElement | null;
    expect(mainContentWrapper).not.toBeNull();
    expect(mainContentWrapper?.className).toContain('h-full');
    expect(mainContentWrapper?.className).toContain('min-h-0');
    expect(mainContentWrapper?.className).toContain('min-w-0');
    expect(mainContentWrapper?.className).toContain('overflow-hidden');

    const leftPanelWrapper = container.querySelector('[data-testid="panel-left"]')?.parentElement;
    const centerPanelWrapper = container.querySelector('[data-testid="panel-center"]')?.parentElement;
    const rightPanelWrapper = container.querySelector('[data-testid="panel-right"]')?.parentElement;

    expect(leftPanelWrapper?.className).toContain('min-h-0');
    expect(leftPanelWrapper?.className).toContain('overflow-hidden');
    expect(centerPanelWrapper?.className).toContain('min-h-0');
    expect(centerPanelWrapper?.className).toContain('overflow-hidden');
    expect(rightPanelWrapper?.className).toContain('min-h-0');
    expect(rightPanelWrapper?.className).toContain('overflow-hidden');
  });

  it('opens the workspace as soon as critical startup finishes', async () => {
    appBootstrapSnapshot = {
      ...appBootstrapSnapshot,
      phase: 'resuming',
      high: false,
      normal: false,
      low: false,
      ready: false,
    };
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-header"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="panel-center"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-release-notes"]')).toBeNull();
  });

  it('keeps the workspace mounted when opening a server deployment after startup', async () => {
    appState.mode = 'Implement';
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root?.render(<App />); });
    const [binding] = serverExample().current;
    try {
      act(() => openServerItem({ binding, kind: 'deployment', deploymentId: 'deployment-test', minimumRevision: 1 }));
      expect(container.querySelector('[data-testid="panel-center"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="panel-right"]')).toBeNull();
    } finally {
      act(() => closeServerItem());
    }
    expect(container.querySelector('[data-testid="panel-center"]')).not.toBeNull();
  });

  it('hydrates archived conversations even when the left panel starts closed', async () => {
    appState.isLeftPanelOpen = false;
    const { default: App } = await loadApp();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-testid="panel-left"]')).toBeNull();
    expect(hydrateArchivedConversationIdsMock).toHaveBeenCalledTimes(1);
  });

  it('shows the graph on request and restores the agent list in a narrow window', async () => {
    appState.mode = 'Implement';
    appState.selectedTaskId = 'previous-task';
    appState.rightPanelWidth = window.innerWidth;
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    openWorkflowRun030({ scope: inspectionFixture030().state.scope });
    await act(async () => { root?.render(<App />); });
    expect(container.querySelector('[data-tour-id="right-panel"]')).toBeNull();
    expect(container.querySelector('[data-tour-id="left-panel"]')).not.toBeNull();
    await act(async () => setOperateGraphOpen(true));
    expect(container.querySelector('[data-tour-id="right-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-tour-id="left-panel"]')).toBeNull();
    await act(async () => setOperateGraphOpen(false));
    expect(container.querySelector('[data-tour-id="right-panel"]')).toBeNull();
    expect(container.querySelector('[data-tour-id="left-panel"]')).not.toBeNull();
    expect(appState.isRightPanelOpen).toBe(true);
  });

  it('only reserves space for the Operate panel while an execution is open', async () => {
    appState.mode = 'Implement';
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => { root?.render(<App />); });
    expect(container.querySelector('[data-tour-id="right-panel"]')).toBeNull();
    expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);

    await act(async () => {
      openWorkflowRun030({ scope: { systemStartId: 'run-1' } } as Parameters<typeof openWorkflowRun030>[0]);
      setOperateGraphOpen(true);
    });
    expect(container.querySelector('[data-tour-id="right-panel"]')).not.toBeNull();
    expect(container.querySelectorAll('[role="separator"]')).toHaveLength(2);
  });

  it('localizes both keyboard-accessible panel resizers in French', async () => {
    const { default: App } = await loadApp(frenchLabels);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root?.render(<App />); });

    const handles = container.querySelectorAll('[role="separator"][tabindex="0"]');
    expect(Array.from(handles, handle => handle.getAttribute('aria-label'))).toEqual([
      frenchLabels['common.resizeLeftPanel'],
      frenchLabels['common.resizeRightPanel'],
    ]);
  });

  it('renders the Architect project navigator with both panel resizers', async () => {
    appState.mode = 'Architect';
    appState.leftPanelWidth = 600;
    const { default: App } = await loadApp();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-testid="panel-left"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="panel-center"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="panel-right"]')).not.toBeNull();
    const handles = container.querySelectorAll('[role="separator"][tabindex="0"]');
    expect(Array.from(handles, handle => handle.getAttribute('aria-label'))).toEqual([
      'Resize left panel',
      'Resize right panel',
    ]);
    expect(container.querySelector('[data-testid="panel-left"]')?.parentElement?.style.width).toBe('340px');
  });

  it('temporarily caps the Operate graph at half the window width', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    appState.mode = 'Implement';
    appState.rightPanelWidth = 600;
    appState.setRightPanelWidth = mock();
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    openWorkflowRun030({ scope: inspectionFixture030().state.scope });
    setOperateGraphOpen(true);
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 700 });
      await act(async () => { root?.render(<App />); });
      expect(container.querySelector<HTMLElement>('[data-tour-id="right-panel"]')?.style.width).toBe('350px');
      const handle = container.querySelector('[role="separator"]');
      if (!handle) throw new Error('Missing graph resize handle');
      await act(async () => {
        handle.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
        );
      });
      expect(appState.setRightPanelWidth).not.toHaveBeenCalled();
      await act(async () => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1500 });
        window.dispatchEvent(new Event('resize'));
      });
      expect(container.querySelector<HTMLElement>('[data-tour-id="right-panel"]')?.style.width).toBe('600px');
      expect(appState.setRightPanelWidth).not.toHaveBeenCalled();
    } finally {
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth);
      else Reflect.deleteProperty(window, 'innerWidth');
    }
  });

  it('reserves the Architect conversation during drags and restores the navigator after a resize', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const resize = (width: number) => act(async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      window.dispatchEvent(new Event('resize'));
    });
    appState.mode = 'Architect';
    appState.architectLeftPanelWidth = 300;
    appState.rightPanelWidth = 420;
    appState.setArchitectLeftPanelWidth = mock();
    appState.setRightPanelWidth = mock();
    appState.setLeftPanelOpen = mock();
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await resize(1280);
      await act(async () => { root?.render(<App />); });
      const handles = container.querySelectorAll<HTMLButtonElement>('[role="separator"]');
      const drag = (handle: Element, delta: number) => act(() => {
        handle.dispatchEvent(new MouseEvent('mousedown', { clientX: 500, bubbles: true }));
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 500 + delta }));
        document.dispatchEvent(new MouseEvent('mouseup'));
      });
      drag(handles[0], 300);
      drag(handles[1], -300);
      expect(appState.setArchitectLeftPanelWidth).toHaveBeenCalledWith(380);
      expect(appState.setRightPanelWidth).toHaveBeenCalledWith(500);

      appState.architectLeftPanelWidth = 420;
      appState.rightPanelWidth = 600;
      await resize(1024);
      expect(container.querySelector('[data-tour-id="left-panel"]')).toBeNull();
      expect(container.querySelector<HTMLElement>('[data-tour-id="right-panel"]')?.style.width).toBe('512px');
      expect(container.querySelector('[data-tour-id="center-panel"]')).not.toBeNull();
      await resize(1500);
      expect(container.querySelector<HTMLElement>('[data-tour-id="left-panel"]')?.style.width).toBe('420px');
      expect(container.querySelector<HTMLElement>('[data-tour-id="right-panel"]')?.style.width).toBe('600px');
      expect(appState.setLeftPanelOpen).not.toHaveBeenCalled();
    } finally {
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth);
      else Reflect.deleteProperty(window, 'innerWidth');
    }
  });

  it('ignores the right panel shortcut in a two-pane Chat view', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    appState.isRightPanelOpen = false;
    appState.setLeftPanelOpen = mock();
    appState.setRightPanelOpen = mock();
    const { default: App } = await loadApp();
    const views = await import('./composition/workspaceViews');
    const resolve = views.resolveWorkspaceView;
    spyOn(views, 'resolveWorkspaceView').mockImplementation((session) => {
      const view = resolve(session);
      return view && { ...view, panels: { left: view.panels.left, center: view.panels.center } };
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });
      await act(async () => { root?.render(<App />); });
      expect(container.querySelector('[data-tour-id="left-panel"]')).not.toBeNull();
      expect(toggleRightFromShortcut).toBeDefined();
      await act(async () => { toggleRightFromShortcut?.(); });
      expect(appState.setLeftPanelOpen).not.toHaveBeenCalled();
      expect(appState.setRightPanelOpen).not.toHaveBeenCalled();
    } finally {
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth);
      else Reflect.deleteProperty(window, 'innerWidth');
    }
  });

  it('collapses the Chat navigator on the right panel shortcut and restores it when widened', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    appState.isRightPanelOpen = false;
    appState.setLeftPanelOpen = (open) => { appState.isLeftPanelOpen = open; };
    appState.setRightPanelOpen = (open) => { appState.isRightPanelOpen = open; };
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });
      await act(async () => { root?.render(<App />); });
      await act(async () => { toggleRightFromShortcut?.(); root?.render(<App />); });
      expect(container.querySelector('[data-tour-id="left-panel"]')).toBeNull();
      expect(container.querySelector('[data-tour-id="right-panel"]')).not.toBeNull();
      await act(async () => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
        window.dispatchEvent(new Event('resize'));
      });
      expect(container.querySelector('[data-tour-id="left-panel"]')).not.toBeNull();
      expect(container.querySelector('[data-tour-id="right-panel"]')).not.toBeNull();
    } finally {
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth);
      else Reflect.deleteProperty(window, 'innerWidth');
    }
  });

  it('reveals the hidden Architect navigator with the shortcut and restores the graph when widened', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    appState.mode = 'Architect';
    appState.rightPanelWidth = 400;
    appState.setLeftPanelOpen = (open) => { appState.isLeftPanelOpen = open; };
    appState.setRightPanelOpen = (open) => { appState.isRightPanelOpen = open; };
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
      await act(async () => { root?.render(<App />); });
      expect(container.querySelector('[data-tour-id="left-panel"]')).toBeNull();
      await act(async () => { toggleLeftFromShortcut?.(); root?.render(<App />); });
      expect(container.querySelector('[data-tour-id="left-panel"]')).not.toBeNull();
      expect(container.querySelector('[data-tour-id="right-panel"]')).toBeNull();
      await act(async () => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
        window.dispatchEvent(new Event('resize'));
      });
      expect(container.querySelector('[data-tour-id="left-panel"]')).not.toBeNull();
      expect(container.querySelector('[data-tour-id="right-panel"]')).not.toBeNull();
    } finally {
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth);
      else Reflect.deleteProperty(window, 'innerWidth');
    }
  });

  it('keeps the selected Architect version accessible on narrow screens with the right panel collapsed', async () => {
    appState.mode = 'Architect';
    appState.isRightPanelOpen = false;
    const { default: App } = await loadApp();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    useArchitectLibraryStore.setState({ versionNumber: 1 });
    try {
      await act(async () => { root?.render(<App />); });

      const center = container.querySelector('[data-testid="panel-center"]')?.parentElement;
      const right = container.querySelector('[data-testid="panel-right"]')?.parentElement;
      expect(center?.className).toContain('max-sm:hidden');
      expect(right?.className).toContain('min-w-full');
      expect(right?.className).toContain('sm:hidden');
    } finally {
      await act(async () => { useArchitectLibraryStore.setState({ versionNumber: null }); });
    }
  });

  it('keeps Architect import diagnostics in an on-demand dialog and retries without replacing the shell', async () => {
    const diagnostic = '/projects/example: No such file or directory\nworkspace.json: Unreadable registry';
    appBootstrapSnapshot.warnings = { 'Architect library import': diagnostic };
    const { default: App } = await loadApp();
    const { notify } = await import('./components/ui/toastService');
    const notification = spyOn(notify, 'actionRequired').mockReturnValue('architect-import-test');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => root?.render(<App />));
    expect(container.querySelector('[data-testid="panel-center"]')).not.toBeNull();
    expect(notification).toHaveBeenCalledTimes(1);
    const [, options] = notification.mock.calls[0];
    expect(options.description).toContain('You can keep using Macro');
    expect(options.description).not.toContain('/projects/example');
    const importDialog = () => document.querySelector('[role="dialog"][aria-describedby="architect-import-retry-hint"]');
    expect(!!importDialog()).toBe(false);
    await act(async () => options.actions[0].onClick());
    const dialog = importDialog();
    expect(dialog?.querySelector('pre')?.textContent).toBe(diagnostic);
    expect(dialog?.textContent).toContain('Make any missing folders available');
    await act(async () => dialog?.querySelector('button')?.click());
    expect(!!importDialog()).toBe(false);
    const { useArchitectLibraryStore } = await import('./stores/useArchitectLibraryStore');
    const { architectLibrary } = await import('./services/ipc/architectLibrary');
    const project = { id: 'project', name: 'Notes' };
    const blueprint = { id: 'imported', projectId: project.id, name: 'Actions', revision: 1,
      archived: false, conversationId: null, origin: null };
    spyOn(architectLibrary, 'listProjects').mockResolvedValue([project]);
    spyOn(architectLibrary, 'listBlueprints').mockResolvedValue([blueprint]);
    const previous = useArchitectLibraryStore.getState();
    useArchitectLibraryStore.setState({ projectId: project.id, projects: { status: 'ready', value: [project] },
      blueprints: { status: 'ready', value: [] } });
    retryArchitectLibraryMock.mockImplementationOnce(async () => { throw new Error(diagnostic); });
    retryArchitectLibraryMock.mockImplementationOnce(async () => { appBootstrapSnapshot.warnings = {}; });
    try {
      await act(async () => {
        await expect(options.actions[1].onClick()).rejects.toThrow('Architect library import is incomplete.');
      });
      expect(importDialog()?.querySelector('pre')?.textContent).toBe(diagnostic);
      await act(async () => options.actions[1].onClick());
      expect(!!importDialog()).toBe(false);
      expect(useArchitectLibraryStore.getState().blueprints).toEqual({ status: 'ready', value: [blueprint] });
    } finally {
      useArchitectLibraryStore.setState(previous, true);
    }
    expect(retryArchitectLibraryMock).toHaveBeenCalledTimes(2);
    expect(restartBootstrapMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="panel-center"]')).not.toBeNull();
  });

  it('renders startup chrome while critical boot is pending', async () => {
    appBootstrapSnapshot = {
      ...appBootstrapSnapshot,
      phase: 'critical',
      critical: false,
      ready: false,
    };
    const { default: App } = await loadApp(frenchLabels);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[role="status"]')?.textContent).toBe(frenchLabels['startup.loading']);
    expect(container.querySelector('.macro-app-shell')).toBeNull();
    expect(container.querySelector('[data-testid="mock-release-notes"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="mock-skeleton"]').length).toBeGreaterThan(0);
  });

  for (const browserRuntime of [true, false]) {
    it(`retries startup by ${browserRuntime ? 'reloading the browser session' : 'restarting native bootstrap'}`, async () => {
      browserRuntimeEnabled = browserRuntime;
      appBootstrapSnapshot = {
        ...appBootstrapSnapshot, phase: 'error', critical: false, ready: false,
        startupError: { message: 'Session replaced', failedSteps: ['Bootstrap import'] },
      };
      const { default: App } = await loadApp();
      const reload = spyOn(window.location, 'reload').mockImplementation(() => undefined);
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root?.render(<App />));
      // A lost session must never reclaim ownership automatically.
      expect(reload).not.toHaveBeenCalled();
      await act(async () => container!.querySelector<HTMLButtonElement>('button')!.click());
      expect(reload).toHaveBeenCalledTimes(browserRuntime ? 1 : 0);
      expect(restartBootstrapMock).toHaveBeenCalledTimes(browserRuntime ? 0 : 1);
    });
  }

  it('renders a startup error instead of an infinite loader', async () => {
    appBootstrapSnapshot = {
      ...appBootstrapSnapshot,
      phase: 'error',
      critical: false,
      ready: false,
      startupError: {
        message: 'Critical bootstrap failed.',
        failedSteps: ['App Critical'],
        details: 'boom',
      },
    };
    const { default: App } = await loadApp();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).toContain('Macro could not finish booting.');
    expect(container.textContent).toContain(
      'Macro could not initialize its local data. You can retry safely.'
    );
    expect(container.textContent).not.toContain('Critical bootstrap failed.');
    expect(container.textContent).not.toContain('App Critical');
  });
});
