import { expect, it, mock } from 'bun:test';

mock.module('xterm', () => ({
  Terminal: class {
    options = {};
    cols = 100;
    rows = 30;
    _core = { _renderService: { hasRenderer: () => true } };
    loadAddon() {}
    registerLinkProvider() { return { dispose() {} }; }
    onData() { return { dispose() {} }; }
    open() {}
    focus() {}
    refresh() {}
    dispose() {}
  },
}));
mock.module('xterm-addon-fit', () => ({ FitAddon: class { fit() {} } }));

const nextFrame = () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));

it('reports unchanged dimensions once per live session after mounting offline', async () => {
  const { createTerminalRuntime } = await import('./terminalRuntime');
  const runtime = createTerminalRuntime();
  const hostElement = document.createElement('div');
  Object.defineProperties(hostElement, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  document.body.appendChild(hostElement);
  const onResize = mock((_cols: number, _rows: number) => undefined);
  const tab = { tabId: 'tab', snapshot: '', onInput: () => undefined, onResize };
  try {
    runtime.attachTab({ ...tab, hostElement, hasLiveSession: false });
    await nextFrame();
    expect(onResize).not.toHaveBeenCalled();

    runtime.syncTab({ ...tab, hasLiveSession: true });
    await nextFrame();
    expect(onResize.mock.calls).toEqual([[100, 30]]);

    runtime.syncTab({ ...tab, hasLiveSession: true });
    runtime.resizeTab(tab.tabId);
    await nextFrame();
    expect(onResize).toHaveBeenCalledTimes(1);

    runtime.syncTab({ ...tab, hasLiveSession: false });
    runtime.syncTab({ ...tab, hasLiveSession: true });
    await nextFrame();
    expect(onResize.mock.calls).toEqual([[100, 30], [100, 30]]);
  } finally {
    runtime.disposeAll();
    hostElement.remove();
    mock.restore();
  }
});
