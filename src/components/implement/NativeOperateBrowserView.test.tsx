import { afterEach, expect, it, mock } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { OperateBrowserSession } from '../../services/operateBrowserSession';
import NativeOperateBrowserView from './NativeOperateBrowserView';

afterEach(() => clearMocks());
const delay = () => new Promise(resolve => setTimeout(resolve, 40));

it('hides for a dialog, retains the native page across mounts and releases it on tab close', async () => {
  const calls: Array<{ command: string; args: unknown }> = [];
  mockIPC((command, args) => { calls.push({ command, args }); }, { shouldMockEvents: true });
  const session = new OperateBrowserSession('https://example.com/', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  const mount = async () => {
    await act(async () => { root.render(<NativeOperateBrowserView session={session} active pageZoom={1.25} />); });
    (container.firstElementChild as HTMLElement).getBoundingClientRect = () => new window.DOMRect(200, 80, 360, 500);
    await act(async () => { window.dispatchEvent(new Event('resize')); await delay(); });
  };
  try {
    await mount();
    expect(calls.at(-1)).toMatchObject({
      command: 'operate_browser_sync',
      args: { url: 'https://example.com/', zoom: 1.25, bounds: { x: 200, y: 80, width: 360, height: 500 } },
    });
    await act(async () => { document.body.append(dialog); await delay(); });
    expect(calls.at(-1)).toMatchObject({ command: 'operate_browser_sync', args: { bounds: null } });
    await act(async () => { dialog.remove(); await delay(); });
    expect(calls.at(-1)).toMatchObject({
      command: 'operate_browser_sync', args: { url: null, bounds: { x: 200, width: 360 } },
    });
    await act(async () => root.render(null));
    expect(calls.at(-1)).toMatchObject({ command: 'operate_browser_sync', args: { bounds: null } });
    await mount();
    expect(calls.at(-1)).toMatchObject({ args: { url: null, label: session.label, zoom: 1.25 } });
    expect(calls.every(call => call.command !== 'operate_browser_close')).toBe(true);
  } finally {
    await act(async () => root.unmount());
    session.close();
    dialog.remove();
    container.remove();
  }
  expect(calls.at(-1)?.command).toBe('operate_browser_close');
});

it('does no layout work for chat mutations or hidden tabs and resizes only the selected page', async () => {
  const invoke = mock(() => undefined);
  mockIPC(invoke, { shouldMockEvents: true });
  const tabs = Array.from({ length: 10 }, () => new OperateBrowserSession('https://example.com/', true));
  const container = document.body.appendChild(document.createElement('div'));
  const chat = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const rect = mock(() => new window.DOMRect(0, 0, 320, 400));
  const hidden = mock(() => new window.DOMRect());
  try {
    await act(async () => root.render(tabs.map((session, index) =>
      <NativeOperateBrowserView key={session.label} session={session} active={index === 0} pageZoom={1} />)));
    [...container.children].forEach((node, index) => { node.getBoundingClientRect = index ? hidden : rect; });
    window.dispatchEvent(new Event('resize'));
    await delay();
    expect(rect).toHaveBeenCalled();
    rect.mockClear();
    invoke.mockClear();
    for (let i = 0; i < 20; i++) chat.append(document.createElement('span'));
    await delay();
    expect(rect).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('resize'));
    await delay();
    expect(rect).toHaveBeenCalledTimes(1);
    expect(hidden).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    tabs.forEach(tab => tab.close());
    container.remove();
    chat.remove();
  }
});
