import { expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import NativeOperateBrowserView from './NativeOperateBrowserView';

it('positions the native page, hides it behind a dialog and closes it on unmount', async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = [];
  installTauriRuntimeMock(async (command, args) => { calls.push({ command, args }); });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  const delay = () => new Promise(resolve => setTimeout(resolve, 40));
  const rect = mock(() => new window.DOMRect(200, 80, 360, 500));
  const onError = mock();

  try {
    await act(async () => {
      root.render(<NativeOperateBrowserView navigation={{ url: 'https://example.com/', reload: false }} onPage={() => {}} onError={onError} />);
    });
    (container.firstElementChild as HTMLElement).getBoundingClientRect = rect;
    await act(async () => { window.dispatchEvent(new Event('resize')); await delay(); });
    expect(calls.at(-1)).toMatchObject({
      command: 'operate_browser_sync',
      args: { url: 'https://example.com/', bounds: { x: 200, y: 80, width: 360, height: 500 } },
    });

    await act(async () => { document.body.append(dialog); await delay(); });
    expect(calls.at(-1)).toMatchObject({ command: 'operate_browser_sync', args: { bounds: null } });

    await act(async () => { dialog.remove(); await delay(); });
    expect(calls.at(-1)).toMatchObject({
      command: 'operate_browser_sync', args: { url: null, bounds: { x: 200, width: 360 } },
    });
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    dialog.remove();
    container.remove();
    removeTauriRuntimeMock();
  }
  expect(calls.at(-1)?.command).toBe('operate_browser_close');
});
