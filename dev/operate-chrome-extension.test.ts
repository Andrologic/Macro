import { expect, it, mock } from 'bun:test';
import { pickElement } from '../src-tauri/chrome-extension/picker.js';

it('declines the element picker before installing it on a sign-in or payment page', () => {
  const expected = { error: 'privatePage' };
  expect(pickElement('https://another.example.test', 'Pick')).toEqual(expected);
  const field = document.body.appendChild(document.createElement('input'));
  field.type = 'password';
  expect(pickElement(location.origin, 'Pick')).toEqual(expected);
  field.type = 'text';
  for (const token of ['section-a USERname', 'webauthn', 'NEW-password', 'one-time-code', 'billing cc-number']) {
    field.setAttribute('autocomplete', token);
    expect(pickElement(location.origin, 'Pick')).toEqual(expected);
  }
});

const event = () => {
  const handlers = new Set<(...args: unknown[]) => void>();
  return {
    addListener: (fn: (...args: unknown[]) => void) => handlers.add(fn),
    dispatch: (...args: unknown[]) => handlers.forEach(fn => fn(...args)),
  };
};

type PopupState = { origin: string; selection?: { tag: string; text: string }; other?: boolean; error?: string };

it('shares only the origin until the user previews and sends an excerpt, then forgets it on navigation', async () => {
  const environment = globalThis as typeof globalThis & { chrome?: unknown };
  const original = environment.chrome;
  const page = { id: 12, windowId: 5, incognito: false, url: 'https://example.test/preview?test=1#heading', title: 'Private title' };
  let activeTab = page;
  const port = { onMessage: event(), onDisconnect: event(), postMessage: mock(), disconnect: mock() };
  const runtime = { getURL: (name: string) => 'chrome-extension://example/' + name, onMessage: event(), connectNative: () => port };
  const tabs = { onUpdated: event(), onRemoved: event(), onReplaced: event(), query: async () => [activeTab] };
  const scripting = { executeScript: mock(async (_options: { target: { tabId: number } }) =>
    [{ result: { tag: 'h1', text: 'Example heading' } }]) };
  environment.chrome = { runtime, tabs, scripting, action: { setBadgeText() {} }, i18n: { getMessage: (key: string) => key } };
  const request = (kind: string, fields = {}) => new Promise<PopupState>(resolve => {
    runtime.onMessage.dispatch({ kind, ...fields }, { url: runtime.getURL('popup.html') }, resolve);
  });
  try {
    await import('../src-tauri/chrome-extension/worker.js');
    const code = '123456abcdef';
    const initial = page.url;
    for (const forbidden of ['http://127.example.test', 'https://tauri.localhost/', 'chrome://extensions', 'http://example.test/']) {
      page.url = forbidden;
      expect((await request('connect', { code })).origin).toBe('');
    }
    page.url = initial;
    page.incognito = true;
    expect((await request('connect', { code })).origin).toBe('');
    page.incognito = false;
    expect(port.postMessage).not.toHaveBeenCalled();
    await request('connect', { code });
    expect(port.postMessage.mock.calls).toEqual([[{ kind: 'connect', version: 1, code, origin: 'https://example.test' }]]);
    await request('pick');
    expect(scripting.executeScript).not.toHaveBeenCalled();
    port.onMessage.dispatch({ kind: 'connected', version: 1 });
    await request('pick');
    expect(scripting.executeScript.mock.calls[0][0].target).toEqual({ tabId: page.id });
    expect((await request('status')).selection).toEqual({ tag: 'h1', text: 'Example heading' });
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    // Even another tab on the same origin cannot read or send the selection.
    activeTab = { ...page, id: 13 };
    expect(await request('share')).toEqual({ origin: 'https://example.test', other: true });
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    activeTab = page;
    expect((await request('status')).selection?.text).toBe('Example heading');
    await request('discard');
    await request('share');
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    await request('pick');
    await request('share');
    expect(port.postMessage.mock.calls[1]).toEqual([{ kind: 'selection', tag: 'h1', text: 'Example heading' }]);
    await request('pick');
    tabs.onUpdated.dispatch(page.id, { status: 'loading' });
    expect(port.disconnect).toHaveBeenCalledTimes(1);
    expect((await request('status')).selection).toBeUndefined();
    await request('share');
    expect(port.postMessage).toHaveBeenCalledTimes(2);

    await request('connect', { code });
    port.onMessage.dispatch({ kind: 'connected', version: 1 });
    await request('pick');
    Object.assign(runtime, { lastError: { message: 'Native host has exited.' } });
    port.onDisconnect.dispatch();
    expect(await request('status')).toEqual({ origin: 'https://example.test', error: 'ended' });
    await request('connect', { code });
    port.onDisconnect.dispatch();
    expect((await request('status')).error).toBe('failed');
  } finally {
    if (original === undefined) delete environment.chrome;
    else environment.chrome = original;
  }
});
