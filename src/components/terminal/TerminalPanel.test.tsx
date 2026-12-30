import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TerminalPanel as TerminalPanelComponent } from './TerminalPanel';

type MockTerminalTab = {
  id: string;
  kind: string;
  taskId: string | null;
  projectId: string;
  projectName: string;
  mountName: string;
  workspacePath: string;
  cwd: string;
  title: string;
  status: string;
  snapshot: string;
  lastCommand: string | null;
  lastExitCode: number | null;
  hasLiveSession: boolean;
  isRestored: boolean;
  outputSequence: number;
  hasUnreadOutput: boolean;
  createdAt: string;
  updatedAt: string;
};

const buildTab = (overrides: Partial<MockTerminalTab> = {}): MockTerminalTab => ({
  id: 'terminal-tab-1',
  kind: 'manual',
  taskId: 'task-1',
  projectId: 'project-1',
  projectName: 'Web',
  mountName: 'web',
  workspacePath: '/repo/web',
  cwd: '/repo/web',
  title: 'web - Terminal',
  status: 'idle',
  snapshot: '',
  lastCommand: null,
  lastExitCode: null,
  hasLiveSession: true,
  isRestored: false,
  outputSequence: 0,
  hasUnreadOutput: false,
  createdAt: '2026-05-08T10:00:00.000Z',
  updatedAt: '2026-05-08T10:00:00.000Z',
  ...overrides,
});

const terminalState = {
  tabs: {} as Record<string, MockTerminalTab>,
  reconnectTab: mock(async () => undefined),
  writeInput: mock(async () => undefined),
  resizeTab: mock(async () => undefined),
  interruptTab: mock(async () => buildTab()),
  clearTab: mock(async () => buildTab()),
};

const flushRender = async () => {
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
};

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

let TerminalPanel!: typeof TerminalPanelComponent;
let importCounter = 0;
let terminalRuntimeSearchTabMock: ReturnType<typeof mock>;
let terminalRuntimeClearSearchMock: ReturnType<typeof mock>;

const loadTerminalPanel = async () => {
  importCounter += 1;
  terminalRuntimeSearchTabMock = mock(() => ({ matchIndex: 0, matchCount: 2 }));
  terminalRuntimeClearSearchMock = mock(() => undefined);
  mock.module('react-i18next', () => ({
    useTranslation: () => ({
      t: (_key: string, fallback?: string) => fallback ?? _key,
    }),
  }));
  mock.module('../ui/toastService', () => ({
    notify: {
      error: mock(() => undefined),
    },
  }));
  mock.module('../ui/Icon', () => ({
    Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  }));
  mock.module('./TerminalViewport', () => ({
    TerminalViewport: ({ onClear }: { onClear?: () => void }) => (
      <button type="button" data-testid="mock-terminal-viewport" onClick={onClear}>
        viewport
      </button>
    ),
  }));
  mock.module('../../services/terminalRuntime', () => ({
    default: {
      disposeTab: mock(() => undefined),
      searchTab: terminalRuntimeSearchTabMock,
      clearSearch: terminalRuntimeClearSearchMock,
    },
  }));
  mock.module('../../stores/useTerminalStore', () => ({
    useTerminalStore: <TSelected,>(selector: (state: typeof terminalState) => TSelected) =>
      selector(terminalState),
  }));
  ({ TerminalPanel } = await import(`./TerminalPanel.tsx?terminal-panel-test=${importCounter}`));
};

describe('TerminalPanel', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let toolbar: HTMLDivElement;

  beforeEach(async () => {
    mock.restore();
    terminalState.tabs = { 'terminal-tab-1': buildTab() };
    terminalState.clearTab.mockClear();
    terminalState.interruptTab.mockClear();
    await loadTerminalPanel();
    container = document.createElement('div');
    document.body.appendChild(container);
    toolbar = document.createElement('div');
    document.body.appendChild(toolbar);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await flushRender();
    });
    container?.remove();
    toolbar.remove();
    mock.restore();
    root = null;
    container = null;
  });

  it('wires clear action and hides interrupt action for live terminal tabs', async () => {
    await act(async () => {
      root?.render(<TerminalPanel tabId="terminal-tab-1" toolbar={toolbar} />);
      await flushRender();
    });

    const clearButton = toolbar.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear terminal"]'
    );

    expect(clearButton?.disabled).toBe(false);
    expect(
      toolbar.querySelector<HTMLButtonElement>('button[aria-label="Interrupt terminal"]')
    ).toBeNull();

    await act(async () => {
      clearButton?.click();
      await flushRender();
    });

    expect(terminalState.clearTab).toHaveBeenCalledWith('terminal-tab-1');
    expect(terminalState.interruptTab).not.toHaveBeenCalled();
  });

  it('disables clear action for restored terminal tabs', async () => {
    terminalState.tabs = {
      'terminal-tab-1': buildTab({ hasLiveSession: false, isRestored: true }),
    };

    await act(async () => {
      root?.render(<TerminalPanel tabId="terminal-tab-1" toolbar={toolbar} />);
      await flushRender();
    });

    expect(
      toolbar.querySelector<HTMLButtonElement>('button[aria-label="Clear terminal"]')?.disabled
    ).toBe(true);
    expect(
      toolbar.querySelector<HTMLButtonElement>('button[aria-label="Interrupt terminal"]')
    ).toBeNull();
  });

  it('passes Ctrl-L clear requests from the viewport to the store', async () => {
    await act(async () => {
      root?.render(<TerminalPanel tabId="terminal-tab-1" toolbar={toolbar} />);
      await flushRender();
    });

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="mock-terminal-viewport"]')?.click();
      await flushRender();
    });

    expect(terminalState.clearTab).toHaveBeenCalledWith('terminal-tab-1');
  });

  it('opens terminal search from the toolbar and navigates matches', async () => {
    await act(async () => {
      root?.render(<TerminalPanel tabId="terminal-tab-1" toolbar={toolbar} />);
      await flushRender();
    });

    await act(async () => {
      toolbar.querySelector<HTMLButtonElement>('button[aria-label="Search terminal"]')?.click();
      await flushRender();
    });

    const input = container?.querySelector<HTMLInputElement>('input[placeholder="Search terminal"]');
    expect(input).not.toBeNull();

    await act(async () => {
      setInputValue(input!, 'vite');
      await flushRender();
    });

    expect(terminalRuntimeSearchTabMock).toHaveBeenCalledWith(
      'terminal-tab-1',
      'vite',
      'next',
      null,
      { focusTerminal: false }
    );
    expect(container?.textContent).toContain('1/2');

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')?.click();
      await flushRender();
    });

    expect(terminalRuntimeSearchTabMock).toHaveBeenLastCalledWith(
      'terminal-tab-1',
      'vite',
      'next',
      0,
      { focusTerminal: false }
    );
  });

  it('opens search with Ctrl-F and reselects the query via Ctrl-F, Cmd-F or the toolbar', async () => {
    await act(async () => {
      root?.render(<TerminalPanel tabId="terminal-tab-1" toolbar={toolbar} />);
      await flushRender();
    });

    const viewport = container?.querySelector<HTMLButtonElement>('[data-testid="mock-terminal-viewport"]');
    viewport?.focus();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
      await flushRender();
    });

    const input = container!.querySelector<HTMLInputElement>('input[placeholder="Search terminal"]')!;
    await act(async () => {
      setInputValue(input, 'vite');
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    const searchButton = toolbar.querySelector<HTMLButtonElement>('button[aria-label="Search terminal"]')!;
    for (const trigger of [
      () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })),
      () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true })),
      () => searchButton.click(),
    ]) {
      input.setSelectionRange(2, 2);
      viewport!.focus();
      act(() => { trigger(); });
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('vite');
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(input.value.length);
    }
  });
});
